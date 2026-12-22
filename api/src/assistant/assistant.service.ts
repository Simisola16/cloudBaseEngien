import { Injectable, HttpStatus } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  ASSISTANT_STARTER_PROMPTS,
  BUILTIN_TRAINING_DOCS,
  formatUsd,
  queryTrainedKnowledge,
  type AssistantDoc,
  type AssistantReply,
} from '@cloudbase/shared';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';

const CUSTOM_TRAINING_SETTING_KEY = 'assistant.custom_training_docs';

@Injectable()
export class AssistantService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: ProviderRuntimeService,
    private readonly audit: AuditService,
  ) {}

  async getCustomDocs(): Promise<AssistantDoc[]> {
    try {
      const setting = await this.prisma.systemSetting.findUnique({
        where: { key: CUSTOM_TRAINING_SETTING_KEY },
      });
      if (setting && Array.isArray(setting.value)) {
        return (setting.value as unknown as AssistantDoc[]).map((d) => ({ ...d, isCustom: true }));
      }
    } catch {
      // Fallback safely if table not yet seeded
    }
    return [];
  }

  private async saveCustomDocs(docs: AssistantDoc[], updatedById: string): Promise<void> {
    await this.prisma.systemSetting.upsert({
      where: { key: CUSTOM_TRAINING_SETTING_KEY },
      update: { value: docs as never, updatedById },
      create: {
        key: CUSTOM_TRAINING_SETTING_KEY,
        value: docs as never,
        description: 'Custom admin-trained Q&A knowledge documents for the Database Orbit AI Assistant.',
        updatedById,
      },
    });
  }

  async listKnowledge() {
    const custom = await this.getCustomDocs();
    return {
      stats: {
        builtInCount: BUILTIN_TRAINING_DOCS.length,
        customCount: custom.length,
        totalCount: BUILTIN_TRAINING_DOCS.length + custom.length,
        externalLlmConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY),
      },
      customDocs: custom,
      builtInDocs: BUILTIN_TRAINING_DOCS.map((d) => ({
        id: d.id,
        category: d.category,
        title: d.title,
        keywords: d.keywords,
      })),
    };
  }

  async trainDocument(
    actorId: string,
    input: {
      id?: string;
      title: string;
      category?: string;
      keywords?: string[];
      answer: string;
      sourceTitle?: string;
      sourceHref?: string;
    },
  ): Promise<AssistantDoc> {
    const title = sanitizePlainText(input.title ?? '', 140);
    const answer = sanitizePlainText(input.answer ?? '', 4000);
    if (title.length < 3 || answer.length < 10) {
      throw new AppError('VALIDATION_FAILED', 'Training title (min 3 chars) and answer (min 10 chars) are required.', HttpStatus.BAD_REQUEST);
    }

    const custom = await this.getCustomDocs();
    const keywords =
      Array.isArray(input.keywords) && input.keywords.length > 0
        ? input.keywords.map((k) => sanitizePlainText(k, 40).toLowerCase()).filter(Boolean)
        : title
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length >= 3);

    const doc: AssistantDoc = {
      id: input.id?.trim() || `custom-${randomUUID().slice(0, 8)}`,
      category: sanitizePlainText(input.category || 'Custom Knowledge', 40),
      title,
      keywords,
      answer,
      sources:
        input.sourceHref && input.sourceHref.startsWith('/')
          ? [{ title: sanitizePlainText(input.sourceTitle || title, 80), href: input.sourceHref }]
          : [{ title: 'Documentation', href: '/docs' }],
      followUps: ASSISTANT_STARTER_PROMPTS.slice(0, 2),
      isCustom: true,
    };

    const next = [...custom.filter((d) => d.id !== doc.id), doc];
    await this.saveCustomDocs(next, actorId);

    await this.audit.log({
      actorId,
      action: 'admin.assistant.trained',
      resourceType: 'AssistantDoc',
      resourceId: doc.id,
      metadata: { title: doc.title, category: doc.category },
    });

    return doc;
  }

  async deleteCustomDocument(actorId: string, id: string): Promise<{ deleted: true }> {
    const custom = await this.getCustomDocs();
    const next = custom.filter((d) => d.id !== id);
    await this.saveCustomDocs(next, actorId);
    await this.audit.log({
      actorId,
      action: 'admin.assistant.doc_deleted',
      resourceType: 'AssistantDoc',
      resourceId: id,
    });
    return { deleted: true };
  }

  private async buildLiveContextNote(query: string): Promise<string | undefined> {
    const q = query.toLowerCase();
    const notes: string[] = [];

    if (/price|pricing|cost|plan|usd/.test(q)) {
      try {
        const plans = await this.prisma.subscriptionPlan.findMany({
          where: { isActive: true, isPublic: true },
          orderBy: { sortOrder: 'asc' },
        });
        if (plans.length > 0) {
          const summary = plans
            .map((p) => `${p.name}: ${p.monthlyPriceCents !== null ? `${formatUsd(p.monthlyPriceCents, { showCents: false })}/mo` : 'Custom'}`)
            .join(' · ');
          notes.push(`_Live control-plane catalogue:_ ${summary}.`);
        }
      } catch {
        // Ignore if DB unavailable
      }
    }

    if (/provider|atlas|mongo|supabase|rds|r2|available|status|configure/.test(q)) {
      try {
        const providers = await this.prisma.provider.findMany({ orderBy: { name: 'asc' } });
        if (providers.length > 0) {
          const states = await Promise.all(
            providers.map(async (p) => `${p.name} (${(await this.runtime.computeAvailability(p)).replace(/_/g, ' ')})`),
          );
          notes.push(`_Live provider readiness:_ ${states.join(' · ')}.`);
        }
      } catch {
        // Ignore if DB unavailable
      }
    }

    return notes.length > 0 ? notes.join('\n') : undefined;
  }

  async chat(message: string): Promise<AssistantReply> {
    const clean = sanitizePlainText(message ?? '', 1200);
    if (!clean) {
      throw new AppError('VALIDATION_FAILED', 'Please enter a message.', HttpStatus.BAD_REQUEST);
    }

    const [customDocs, liveNote] = await Promise.all([
      this.getCustomDocs(),
      this.buildLiveContextNote(clean),
    ]);

    const ragResult = queryTrainedKnowledge(clean, customDocs, liveNote);
    return {
      ...ragResult,
      mode: 'trained-rag',
    };
  }

  getSuggestions() {
    return { suggestions: ASSISTANT_STARTER_PROMPTS };
  }
}
