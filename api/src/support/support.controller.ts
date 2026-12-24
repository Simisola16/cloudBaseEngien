import { Body, Controller, Get, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { sanitizePlainText } from '@cloudbase/security';
import { contactSalesSchema } from '@cloudbase/shared';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppError } from '../common/errors';
import { EmailService } from '../notifications/email.service';

@ApiTags('Support')
@Controller()
export class SupportController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  @Public()
  @Post('contact-sales')
  async contactSales(@Body() rawInput: unknown) {
    const input = contactSalesSchema.parse(rawInput);
    const cleanName = sanitizePlainText(input.name, 100);
    const cleanEmail = input.email.toLowerCase().trim();
    const cleanCompany = sanitizePlainText(input.company, 120);
    const cleanTeamSize = input.teamSize ? sanitizePlainText(input.teamSize, 40) : null;
    const cleanMessage = sanitizePlainText(input.message, 4000);
    await this.prisma.contactSalesLead.create({
      data: {
        name: cleanName,
        email: cleanEmail,
        company: cleanCompany,
        teamSize: cleanTeamSize,
        message: cleanMessage,
      },
    });
    void this.emailService
      .sendContactSalesConfirmationEmail({ to: cleanEmail, name: cleanName, company: cleanCompany })
      .catch(() => {});
    void this.emailService
      .sendAdminClientInquiryAlertEmail({
        clientName: cleanName,
        clientEmail: cleanEmail,
        company: cleanCompany,
        teamSize: cleanTeamSize,
        message: cleanMessage,
      })
      .catch(() => {});
    return { received: true };
  }

  @ApiBearerAuth()
  @Get('support/tickets')
  @RequireOrg()
  @RequirePermissions('support:read')
  async listTickets(@CurrentAuth() auth: AuthContext, @Query('status') status?: string) {
    const tickets = await this.prisma.supportTicket.findMany({
      where: {
        organizationId: auth.organizationId!,
        ...(status ? { status: status as never } : {}),
      },
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
      orderBy: { updatedAt: 'desc' },
    });
    return tickets.map((t) => ({
      id: t.id,
      subject: t.subject,
      category: t.category,
      priority: t.priority,
      status: t.status,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      lastMessageAt: t.messages[0]?.createdAt ?? t.createdAt,
    }));
  }

  @ApiBearerAuth()
  @Post('support/tickets')
  @RequireOrg()
  @RequirePermissions('support:write')
  async createTicket(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      subject: string;
      category?: string;
      priority?: string;
      message: string;
      attachments?: Array<{ name: string; size: number; contentType: string }>;
    },
  ) {
    const subject = sanitizePlainText(body?.subject ?? '', 200);
    const message = sanitizePlainText(body?.message ?? '', 6000);
    if (subject.length < 3 || message.length < 5) {
      throw new AppError('VALIDATION_FAILED', 'Subject (min 3 chars) and message (min 5 chars) are required.', HttpStatus.BAD_REQUEST);
    }
    const ticket = await this.prisma.supportTicket.create({
      data: {
        organizationId: auth.organizationId!,
        createdById: auth.userId,
        subject,
        category: (body.category as never) ?? 'TECHNICAL',
        priority: (body.priority as never) ?? 'NORMAL',
        status: 'OPEN',
      },
    });
    await this.prisma.supportMessage.create({
      data: {
        ticketId: ticket.id,
        authorId: auth.userId,
        body: message,
        isInternal: false,
        attachments: (body.attachments ?? []) as never,
      },
    });
    const org = await this.prisma.organization.findUnique({
      where: { id: auth.organizationId! },
      select: { name: true },
    });
    void this.emailService
      .sendSupportTicketCreatedEmail({
        to: auth.email,
        name: auth.name || 'Customer',
        ticketId: ticket.id,
        subject: ticket.subject,
        category: String(ticket.category),
        priority: String(ticket.priority),
      })
      .catch(() => {});
    void this.emailService
      .sendAdminClientTicketAlertEmail({
        isReply: false,
        ticketId: ticket.id,
        subject: ticket.subject,
        category: String(ticket.category),
        priority: String(ticket.priority),
        clientName: auth.name || 'Customer',
        clientEmail: auth.email,
        organizationName: org?.name,
        message,
      })
      .catch(() => {});
    return ticket;
  }

  @ApiBearerAuth()
  @Get('support/tickets/:id')
  @RequireOrg()
  @RequirePermissions('support:read')
  async getTicket(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id, organizationId: auth.organizationId! },
      include: {
        messages: {
          where: { isInternal: false },
          include: { author: { select: { id: true, name: true, role: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found.', HttpStatus.NOT_FOUND);
    return {
      ...ticket,
      messages: ticket.messages.map((m) => ({
        id: m.id,
        body: m.body,
        attachments: m.attachments,
        createdAt: m.createdAt,
        author: {
          name: m.author.name,
          isStaff: ['SUPPORT_AGENT', 'PLATFORM_ADMIN', 'SUPER_ADMIN'].includes(m.author.role),
        },
      })),
    };
  }

  @ApiBearerAuth()
  @Post('support/tickets/:id/messages')
  @RequireOrg()
  @RequirePermissions('support:write')
  async addMessage(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { body: string }) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id, organizationId: auth.organizationId! },
    });
    if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found.', HttpStatus.NOT_FOUND);
    const text = sanitizePlainText(body?.body ?? '', 6000);
    if (!text) throw new AppError('VALIDATION_FAILED', 'Message body cannot be empty.', HttpStatus.BAD_REQUEST);
    const msg = await this.prisma.supportMessage.create({
      data: { ticketId: ticket.id, authorId: auth.userId, body: text, isInternal: false },
    });
    await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: 'PENDING_SUPPORT', updatedAt: new Date() },
    });
    const org = await this.prisma.organization.findUnique({
      where: { id: auth.organizationId! },
      select: { name: true },
    });
    void this.emailService
      .sendAdminClientTicketAlertEmail({
        isReply: true,
        ticketId: ticket.id,
        subject: ticket.subject,
        category: String(ticket.category),
        priority: String(ticket.priority),
        clientName: auth.name || 'Customer',
        clientEmail: auth.email,
        organizationName: org?.name,
        message: text,
      })
      .catch(() => {});
    return msg;
  }

  @ApiBearerAuth()
  @Patch('support/tickets/:id')
  @RequireOrg()
  @RequirePermissions('support:write')
  async closeTicket(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { status?: string }) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id, organizationId: auth.organizationId! },
    });
    if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found.', HttpStatus.NOT_FOUND);
    if (body?.status !== 'CLOSED') {
      throw new AppError('FORBIDDEN', 'Customers can only close their own support tickets.', HttpStatus.FORBIDDEN);
    }
    return this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
  }
}
