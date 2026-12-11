import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

const mk = <T>(m: T): T => m;

export const metrics = {
  connections: mk(new client.Gauge({ name: 'chat_connections', help: 'Open socket connections on this instance', registers: [registry] })),
  matches: mk(new client.Counter({ name: 'chat_matches_total', help: 'Chats started', labelNames: ['kind'], registers: [registry] })),
  matchWait: mk(new client.Histogram({
    name: 'chat_match_wait_seconds',
    help: 'Time from search start to match',
    buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300],
    registers: [registry],
  })),
  chatDuration: mk(new client.Histogram({
    name: 'chat_duration_seconds',
    help: 'Length of finished chats',
    buckets: [5, 15, 30, 60, 120, 300, 600, 1800, 3600],
    registers: [registry],
  })),
  /** Dropped connections in a chat: 'back' = the tab came back in time, 'expired' = the chat ended. */
  drops: mk(new client.Counter({ name: 'chat_connection_drops_total', help: 'Mid-chat connection drops by outcome', labelNames: ['outcome'], registers: [registry] })),
  rooms: mk(new client.Counter({ name: 'chat_rooms_total', help: 'Private rooms: created, or a chat started in one', labelNames: ['event'], registers: [registry] })),
  messages: mk(new client.Counter({ name: 'chat_messages_total', help: 'Messages relayed', registers: [registry] })),
  rejected: mk(new client.Counter({ name: 'chat_rejected_total', help: 'Rejected actions', labelNames: ['reason'], registers: [registry] })),
  reports: mk(new client.Counter({ name: 'chat_reports_total', help: 'User reports', labelNames: ['reason'], registers: [registry] })),
  bans: mk(new client.Counter({ name: 'chat_bans_total', help: 'Bans and cooldowns applied', labelNames: ['source'], registers: [registry] })),
};
