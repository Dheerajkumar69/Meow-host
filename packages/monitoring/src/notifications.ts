import crypto from 'node:crypto';
import type { DatabaseContext, NotificationProviderMetadata } from '@meowdeploy/database';
import type { Logger } from '@meowdeploy/logging';
import { safeFetch, type DnsResolverFn } from '@meowdeploy/security';
import {
  redactString,
  redactValue,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';

export const NOTIFICATION_EVENT_TYPES = [
  'deployment.failed',
  'process.crashed',
  'process.repeated_restart',
  'disk.threshold',
  'certificate.expiring',
  'job.failed',
  'backup.failed',
  'health.failed',
] as const;

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export interface AlertPayload {
  eventType: NotificationEventType | 'test';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  summary: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface NotificationDeliveryResult {
  providerId: string;
  providerName: string;
  kind: string;
  sent: boolean;
  skippedReason?: string;
  error?: string;
}

export interface NotificationDispatcherOptions {
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  logger: Logger;
  defaultCooldownSeconds?: number;
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  now?: () => Date;
}

export function formatNotificationBody(
  kind: NotificationProviderMetadata['kind'],
  payload: AlertPayload,
  timestamp: string,
): Record<string, unknown> {
  const safeTitle = redactString(payload.title);
  const safeSummary = redactString(payload.summary);
  const safeMeta = payload.metadata ? (redactValue(payload.metadata) as Record<string, unknown>) : {};

  if (kind === 'discord') {
    const color =
      payload.severity === 'critical'
        ? 0xdc2626
        : payload.severity === 'warning'
          ? 0xd97706
          : 0x0f62fe;
    return {
      embeds: [
        {
          title: safeTitle.slice(0, 200),
          description: safeSummary.slice(0, 1500),
          color,
          timestamp,
          fields: [
            { name: 'Event', value: payload.eventType, inline: true },
            { name: 'Severity', value: payload.severity, inline: true },
            ...(payload.resourceId
              ? [{ name: 'Resource', value: payload.resourceId, inline: true }]
              : []),
          ],
          footer: { text: 'MeowDeploy' },
        },
      ],
    };
  }

  return {
    platform: 'meowdeploy',
    eventType: payload.eventType,
    severity: payload.severity,
    title: safeTitle,
    summary: safeSummary,
    resourceId: payload.resourceId ?? null,
    metadata: safeMeta,
    timestamp,
  };
}

export class NotificationDispatcher {
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly logger: Logger;
  private readonly defaultCooldownSeconds: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly dnsResolver: DnsResolverFn | undefined;
  private readonly now: () => Date;
  private readonly lastSentMap = new Map<string, number>();

  constructor(options: NotificationDispatcherOptions) {
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.logger = options.logger.child('notifications');
    this.defaultCooldownSeconds = options.defaultCooldownSeconds ?? 300;
    this.fetchImpl = options.fetchImpl;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => new Date());
  }

  public async dispatch(payload: AlertPayload): Promise<NotificationDeliveryResult[]> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    this.eventBus.emit('alert.triggered', {
      eventType: payload.eventType,
      severity: payload.severity,
      summary: redactString(payload.summary),
      resourceId: payload.resourceId ?? null,
      timestamp: nowIso,
    });

    const providers = this.dbContext.repos.notifications.listEnabledForEvent(payload.eventType);
    const results: NotificationDeliveryResult[] = [];

    for (const provider of providers) {
      const cooldownKey = `${provider.id}:${payload.eventType}:${payload.resourceId ?? 'global'}`;
      const cooldownMs = Math.max(0, provider.cooldownSeconds ?? this.defaultCooldownSeconds) * 1000;
      const lastMs = this.lastSentMap.get(cooldownKey) ?? 0;
      if (cooldownMs > 0 && nowDate.getTime() - lastMs < cooldownMs) {
        results.push({
          providerId: provider.id,
          providerName: provider.name,
          kind: provider.kind,
          sent: false,
          skippedReason: 'Cooldown window active.',
        });
        continue;
      }

      const res = await this.deliverToProvider(provider.id, payload, nowIso);
      if (res.sent) {
        this.lastSentMap.set(cooldownKey, nowDate.getTime());
      }
      results.push(res);
    }

    return results;
  }

  public async sendTest(providerId: string): Promise<NotificationDeliveryResult> {
    return this.deliverToProvider(
      providerId,
      {
        eventType: 'test',
        severity: 'info',
        title: 'MeowDeploy test alert',
        summary: 'Notification channel verified successfully. No secrets are included in alert payloads.',
      },
      this.now().toISOString(),
    );
  }

  private async deliverToProvider(
    providerId: string,
    payload: AlertPayload,
    timestamp: string,
  ): Promise<NotificationDeliveryResult> {
    const { metadata, config } = this.dbContext.repos.notifications.getDecryptedConfig(providerId);

    if (metadata.kind === 'email') {
      const error =
        'Email SMTP delivery is not configured in this build. Use webhook, Discord, or Telegram.';
      this.dbContext.repos.notifications.recordDeliveryResult(providerId, false, error);
      return {
        providerId,
        providerName: metadata.name,
        kind: metadata.kind,
        sent: false,
        error,
      };
    }

    const secrets: string[] = [];
    try {
      let targetUrl = '';
      let body: Record<string, unknown>;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };

      if (metadata.kind === 'webhook') {
        targetUrl = typeof config.url === 'string' ? config.url : '';
        body = formatNotificationBody('webhook', payload, timestamp);
        const secret = typeof config.secret === 'string' ? config.secret : '';
        if (secret) {
          secrets.push(secret);
          const raw = JSON.stringify(body);
          const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
          headers['X-MeowDeploy-Signature'] = `sha256=${sig}`;
        }
      } else if (metadata.kind === 'discord') {
        targetUrl = typeof config.webhookUrl === 'string' ? config.webhookUrl : '';
        secrets.push(targetUrl);
        body = formatNotificationBody('discord', payload, timestamp);
      } else {
        const botToken = typeof config.botToken === 'string' ? config.botToken : '';
        const chatId = typeof config.chatId === 'string' ? config.chatId : '';
        secrets.push(botToken);
        targetUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
        body = {
          chat_id: chatId,
          text: `[${payload.severity.toUpperCase()}] ${redactString(payload.title)}\n${redactString(payload.summary)}`,
        };
      }

      const rawBody = JSON.stringify(body);
      const res = await safeFetch(targetUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        allowedProtocols: ['https:', 'http:'],
        allowCredentials: false,
        maxRedirects: 2,
        timeoutMs: 10_000,
        maxResponseBytes: 64 * 1024,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        ...(this.dnsResolver ? { dnsResolver: this.dnsResolver } : {}),
      });

      if (res.status < 200 || res.status >= 300) {
        const error = redactString(`Provider returned HTTP ${res.status}.`, secrets);
        this.dbContext.repos.notifications.recordDeliveryResult(providerId, false, error);
        return { providerId, providerName: metadata.name, kind: metadata.kind, sent: false, error };
      }

      this.dbContext.repos.notifications.recordDeliveryResult(providerId, true, null);
      return { providerId, providerName: metadata.name, kind: metadata.kind, sent: true };
    } catch (err) {
      const error = redactString(
        err instanceof Error ? err.message : 'Notification delivery failed.',
        secrets,
      );
      this.logger.warn('notification.delivery_failed', {
        providerId,
        kind: metadata.kind,
        error,
      });
      this.dbContext.repos.notifications.recordDeliveryResult(providerId, false, error);
      return { providerId, providerName: metadata.name, kind: metadata.kind, sent: false, error };
    }
  }
}
