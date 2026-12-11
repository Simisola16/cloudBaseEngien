import { Injectable, Optional } from '@nestjs/common';
import { loadConfig, type CloudbaseConfig } from '@cloudbase/config';
import { SecretCipher } from '@cloudbase/security';
import { FlutterwaveBilling, StripeBilling } from '@cloudbase/billing';

@Injectable()
export class AppConfigService {
  readonly config: CloudbaseConfig;
  readonly cipher: SecretCipher;
  readonly flutterwave: FlutterwaveBilling;
  readonly stripe: StripeBilling;

  constructor(@Optional() configOverride?: CloudbaseConfig) {
    this.config = configOverride ?? loadConfig(process.env);
    this.cipher = new SecretCipher(this.config.encryptionMasterKey, 1);
    this.flutterwave = new FlutterwaveBilling({
      secretKey: this.config.flutterwave.secretKey,
      publicKey: this.config.flutterwave.publicKey,
      webhookSecretHash: this.config.flutterwave.webhookSecretHash,
    });
    this.stripe = new StripeBilling({
      secretKey: this.config.stripe.secretKey,
      webhookSecret: this.config.stripe.webhookSecret,
    });
  }
}
