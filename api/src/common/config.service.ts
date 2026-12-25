import { Injectable, Optional } from '@nestjs/common';
import { loadConfig, type CloudbaseConfig } from '@cloudbase/config';
import { SecretCipher } from '@cloudbase/security';
import { FlutterwaveBilling, PayPalBilling, StripeBilling } from '@cloudbase/billing';
import { ContaboClient, VultrClient } from '@cloudbase/providers';

@Injectable()
export class AppConfigService {
  readonly config: CloudbaseConfig;
  readonly cipher: SecretCipher;
  readonly paypal: PayPalBilling;
  readonly flutterwave: FlutterwaveBilling;
  readonly stripe: StripeBilling;
  readonly vultr: VultrClient;
  readonly contabo: ContaboClient;

  constructor(@Optional() configOverride?: CloudbaseConfig) {
    this.config = configOverride ?? loadConfig(process.env);
    this.cipher = new SecretCipher(this.config.encryptionMasterKey, 1);
    this.paypal = new PayPalBilling({
      clientId: this.config.paypal.clientId,
      clientSecret: this.config.paypal.clientSecret,
      webhookId: this.config.paypal.webhookId,
      mode: this.config.paypal.mode,
    });
    this.flutterwave = new FlutterwaveBilling({
      secretKey: this.config.flutterwave.secretKey,
      publicKey: this.config.flutterwave.publicKey,
      webhookSecretHash: this.config.flutterwave.webhookSecretHash,
    });
    this.stripe = new StripeBilling({
      secretKey: this.config.stripe.secretKey,
      webhookSecret: this.config.stripe.webhookSecret,
    });
    this.vultr = new VultrClient({
      apiKey: this.config.vultr.apiKey,
    });
    this.contabo = new ContaboClient({
      clientId: this.config.contabo.clientId,
      clientSecret: this.config.contabo.clientSecret,
      apiUser: this.config.contabo.apiUser,
      apiPassword: this.config.contabo.apiPassword,
    });
  }
}
