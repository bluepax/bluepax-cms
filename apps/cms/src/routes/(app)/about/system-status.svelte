<script lang="ts">
  // The system status on "关于" for admins (chapter 5, docs/adr/0025): the same checks as
  // GET /api/manage/v1/system/status, worked out when the page loads.
  import { invalidateAll } from '$app/navigation';
  import type { CheckStatus, SystemCheckName, SystemStatus } from '@bluepax/cms-client/manage';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { DATA_SOURCE_NAMES } from '#lib/insights.ts';
  import { formatBytes } from '#lib/media.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate } from '#lib/ui.ts';

  let { status }: { status: SystemStatus } = $props();

  let busy = $state(false);
  async function refresh() {
    busy = true;
    try {
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  const statusLabels: Record<CheckStatus, () => string> = {
    ok: m.status_ok,
    warn: m.status_warn,
    fail: m.status_fail,
  };
  const variant = (value: CheckStatus) =>
    value === 'ok' ? 'success' : value === 'fail' ? 'destructive' : 'warning';

  const names: Record<SystemCheckName, () => string> = {
    database: m.status_check_database,
    worker: m.status_check_worker,
    queues: m.status_check_queues,
    backups: m.status_check_backups,
    offsite: m.status_check_offsite,
    disk: m.status_check_disk,
    webhooks: m.status_check_webhooks,
    mail: m.status_check_mail,
    storageSync: m.status_check_storage_sync,
    originCheck: m.status_check_origin_check,
    dataSources: m.status_check_data_sources,
    aiProviders: m.status_check_ai_providers,
    modules: m.status_check_modules,
    clientAddress: m.status_check_client_address,
  };

  const reasons: Record<string, () => string> = {
    no_worker: m.status_reason_no_worker,
    private_address: m.status_reason_private_address,
    heartbeat_late: m.status_reason_heartbeat_late,
    jobs_waiting: m.status_reason_jobs_waiting,
    failed_jobs: m.status_reason_failed_jobs,
    failed_schedules: m.status_reason_failed_schedules,
    not_configured: m.status_reason_not_configured,
    disabled: m.status_reason_disabled,
    never_succeeded: m.status_reason_never_succeeded,
    backup_late: m.status_reason_backup_late,
    last_failed: m.status_reason_last_failed,
    low_space: m.status_reason_low_space,
    unavailable: m.status_reason_unavailable,
    failed_deliveries: m.status_reason_failed_deliveries,
    failed_inquiry_deliveries: m.status_reason_failed_inquiry_deliveries,
    failed_mails: m.status_reason_failed_mails,
    not_enabled: m.status_reason_not_enabled,
    backfilling: m.status_reason_backfilling,
    paused: m.status_reason_paused,
    sync_failed: m.status_reason_sync_failed,
    sync_stalled: m.status_reason_sync_stalled,
    verify_unrecoverable: m.status_reason_verify_unrecoverable,
    never_checked: m.status_reason_never_checked,
    outdated: m.status_reason_outdated,
    check_failed: m.status_reason_check_failed,
    mismatch: m.status_reason_mismatch,
    unreachable: m.status_reason_unreachable,
    stale: m.status_reason_stale,
  };

  /** Codes that mean something else for one check (docs/adr/0032). */
  const checkReasons: Partial<Record<SystemCheckName, Record<string, () => string>>> = {
    offsite: {
      not_enabled: m.status_reason_offsite_not_enabled,
      backups_disabled: m.status_reason_offsite_backups_disabled,
      untested: m.status_reason_offsite_untested,
      never_succeeded: m.status_reason_offsite_never_succeeded,
      offsite_late: m.status_reason_offsite_late,
      last_failed: m.status_reason_offsite_last_failed,
    },
    // docs/adr/0055: the same codes, said for the dashboards' data sources.
    dataSources: {
      not_configured: m.status_reason_sources_not_configured,
      sync_failed: m.status_reason_source_failed,
      sync_late: m.status_reason_source_late,
    },
    // docs/adr/0074: the providers of AI writing and translation.
    aiProviders: {
      not_configured: m.status_reason_ai_not_configured,
      default_untested: m.status_reason_ai_default_untested,
      default_refused: m.status_reason_ai_default_refused,
      cost_limit: m.status_reason_ai_cost_limit,
    },
  };
  const reasonText = (name: SystemCheckName, code: string) =>
    (checkReasons[name]?.[code] ?? reasons[code])?.() ?? code;

  const uses: Record<string, () => string> = {
    uploads: m.status_disk_uploads,
    backups: m.status_disk_backups,
  };

  /** One line of values per check. */
  function details(name: SystemCheckName): string[] {
    const { checks } = status;
    switch (name) {
      case 'database':
        return [m.status_database_detail({ ms: String(checks.database.latencyMs) })];
      case 'worker': {
        const { workers, lastHeartbeatAt } = checks.worker;
        if (workers.length > 0) {
          return [
            m.status_worker_detail({
              count: String(workers.length),
              date: formatDate(workers[0]!.heartbeatAt),
            }),
          ];
        }
        return [
          lastHeartbeatAt
            ? m.status_worker_last({ date: formatDate(lastHeartbeatAt) })
            : m.status_worker_never(),
        ];
      }
      case 'queues': {
        const { queues, failedSchedules } = checks.queues;
        const lines: string[] = [];
        for (const queue of queues) {
          if (queue.due > 0 && !queue.served) {
            lines.push(m.status_queue_unserved({ queue: queue.name, count: String(queue.due) }));
          } else if (queue.due > 0) {
            lines.push(
              m.status_queue_waiting({
                queue: queue.name,
                count: String(queue.due),
                date: formatDate(queue.oldestDueAt),
              }),
            );
          }
          if (queue.failed > 0) {
            lines.push(m.status_queue_failed({ queue: queue.name, count: String(queue.failed) }));
          }
        }
        if (failedSchedules > 0) {
          lines.push(m.status_queues_schedules({ count: String(failedSchedules) }));
        }
        return lines.length > 0 ? lines : [m.status_queues_idle()];
      }
      case 'backups': {
        const { lastSuccess } = checks.backups;
        return [
          lastSuccess
            ? m.status_backups_last({
                date: formatDate(lastSuccess.finishedAt),
                size: lastSuccess.bytes === null ? '—' : formatBytes(lastSuccess.bytes),
              })
            : m.status_backups_none(),
        ];
      }
      case 'offsite': {
        const { enabled, bucket, newest, lastSuccess } = checks.offsite;
        if (!enabled) return [];
        const lines = [
          newest
            ? m.status_offsite_newest({ file: newest.file, date: formatDate(newest.takenAt) })
            : m.status_offsite_none(),
        ];
        if (lastSuccess) {
          lines.push(
            m.status_offsite_last({
              date: formatDate(lastSuccess.finishedAt),
              count: String(lastSuccess.uploaded),
            }),
          );
        }
        if (bucket) lines.push(m.status_offsite_bucket({ bucket }));
        return lines;
      }
      case 'disk':
        return checks.disk.volumes.map((volume) =>
          m.status_disk_volume({
            uses: volume.uses.map((use) => uses[use]?.() ?? use).join(m.list_separator()),
            free: formatBytes(volume.freeBytes),
            total: formatBytes(volume.totalBytes),
          }),
        );
      case 'webhooks': {
        const { configured, last24h, inquiries } = checks.webhooks;
        const lines =
          !configured && last24h.delivered + last24h.failed + last24h.pending === 0
            ? [m.status_webhooks_off()]
            : [
                m.status_webhooks_detail({
                  delivered: String(last24h.delivered),
                  failed: String(last24h.failed),
                  pending: String(last24h.pending),
                }),
              ];
        if (inquiries) {
          lines.push(
            m.status_webhooks_inquiries({
              addresses: String(inquiries.addresses),
              delivered: String(inquiries.last24h.delivered),
              failed: String(inquiries.last24h.failed),
              pending: String(inquiries.last24h.pending),
            }),
          );
        }
        return lines;
      }
      case 'mail': {
        const { configured, last24h } = checks.mail;
        if (!configured && last24h.sent + last24h.failed + last24h.pending === 0) {
          return [m.status_mail_off()];
        }
        return [
          m.status_mail_detail({
            sent: String(last24h.sent),
            failed: String(last24h.failed),
            pending: String(last24h.pending),
          }),
        ];
      }
      case 'storageSync': {
        const sync = checks.storageSync;
        if (sync.mode === 'local') return [];
        const lines = [
          m.status_storage_sync_detail({
            pending: String(sync.pending),
            failed: String(sync.failed),
          }),
        ];
        if (sync.backfill && !sync.backfill.completedAt) {
          lines.push(
            m.status_storage_sync_backfill({
              synced: String(sync.backfill.synced),
              total: String(sync.backfill.total),
            }),
          );
        }
        if (sync.lastSyncedAt) {
          lines.push(m.status_storage_sync_last({ date: formatDate(sync.lastSyncedAt) }));
        }
        lines.push(
          m.status_storage_sync_origin({
            origin: sync.origin === 'r2' ? m.media_origin_r2() : m.media_origin_local(),
          }),
        );
        if (sync.verification) {
          lines.push(m.status_storage_sync_verified({ date: formatDate(sync.verification.at) }));
        }
        return lines;
      }
      case 'originCheck': {
        const { latest, running } = checks.originCheck;
        const lines: string[] = [];
        if (latest) {
          lines.push(
            m.status_origin_check_last({
              date: formatDate(latest.at),
              pages: String(latest.pages),
              failed: String(latest.pagesFailed),
              addresses: String(latest.counts?.addresses ?? 0),
            }),
          );
          if (latest.counts) {
            const counts = latest.counts;
            lines.push(
              m.status_origin_check_shares({
                local: String(counts.local),
                proxied: String(counts.proxied),
                r2: String(counts.r2),
                other: String(counts.other - counts.proxied),
              }),
              m.status_origin_check_problems({
                mismatch: String(counts.mismatch),
                unreachable: String(counts.unreachable),
                stale: String(counts.stale),
              }),
            );
          }
        }
        if (running) lines.push(m.status_origin_check_running());
        return lines;
      }
      case 'dataSources':
        return (checks.dataSources?.sources ?? []).flatMap((source) => {
          // Citation monitoring is no product name: it is called what its panel is called.
          const name =
            source.key === 'citations'
              ? m.insights_panel_citations_title()
              : (DATA_SOURCE_NAMES[source.key] ?? source.key);
          const last = source.lastSuccessAt
            ? m.status_data_source_last({ source: name, date: formatDate(source.lastSuccessAt) })
            : m.status_data_source_never({ source: name });
          // The one failure only an admin can end (docs/adr/0064): said in so many words.
          return source.error === 'grant_revoked'
            ? [last, m.status_data_source_grant_revoked({ source: name })]
            : [last];
        });
      case 'aiProviders': {
        const ai = checks.aiProviders;
        if (!ai || ai.providers === 0) return [];
        const values = { providers: String(ai.providers), spent: ai.spentUsd.toFixed(2) };
        return [
          ai.limitUsd === null
            ? m.status_ai_detail(values)
            : m.status_ai_detail_limit({ ...values, limit: ai.limitUsd.toFixed(2) }),
        ];
      }
      case 'modules':
        return [checks.modules.enabled.join(', ')];
      case 'clientAddress': {
        const { address, viaCloudflare, ranges } = checks.clientAddress;
        const count = String(ranges.count);
        return [
          address === null
            ? m.status_client_address_unknown()
            : viaCloudflare
              ? m.status_client_address_cloudflare({ address })
              : m.status_client_address_direct({ address }),
          ranges.updatedAt
            ? m.status_client_address_ranges_official({
                count,
                date: formatDate(ranges.updatedAt),
              })
            : m.status_client_address_ranges_builtin({ count }),
        ];
      }
    }
  }

  const rows = $derived(
    // A check that depends on a module (dataSources) is absent while the module is off.
    (Object.keys(names) as SystemCheckName[]).flatMap((name) => {
      const check = status.checks[name];
      if (!check) return [];
      return {
        name,
        status: check.status,
        reasons: (check.reasons as string[]).map((r) => reasonText(name, r)),
        details: details(name),
      };
    }),
  );
</script>

<Card.Root class="max-w-3xl" data-testid="system-status">
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      {m.about_status()}
      <Badge variant={variant(status.status)}>
        {statusLabels[status.status]()}
      </Badge>
    </Card.Title>
    <Card.Description>
      {m.about_status_hint({ date: formatDate(status.checkedAt) })}
    </Card.Description>
  </Card.Header>
  <Card.Content>
    <ul class="divide-y text-sm">
      {#each rows as row (row.name)}
        <li class="grid gap-x-4 gap-y-1 py-3 sm:grid-cols-[10rem_5rem_1fr]">
          <span class="font-medium">{names[row.name]()}</span>
          <span>
            <Badge variant={variant(row.status)}>
              {statusLabels[row.status]()}
            </Badge>
          </span>
          <div class="grid gap-1">
            {#each row.details as line, i (i)}
              <span class="text-muted-foreground break-words">{line}</span>
            {/each}
            {#each row.reasons as reason (reason)}
              <span>{reason}</span>
            {/each}
          </div>
        </li>
      {/each}
    </ul>
  </Card.Content>
  <Card.Footer>
    <Button type="button" variant="outline" size="sm" disabled={busy} onclick={refresh}>
      {m.about_status_refresh()}
    </Button>
  </Card.Footer>
</Card.Root>
