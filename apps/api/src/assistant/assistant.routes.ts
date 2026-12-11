const ID = '[0-9a-fA-F-]{36}';

type Rule = { method: string; path: RegExp; fields?: string[] };

const get = (path: string): Rule => ({ method: 'GET', path: new RegExp(`^${path}$`) });
const write = (method: string, path: string, fields?: string[]): Rule => ({ method, path: new RegExp(`^${path}$`), fields });

/**
 * Wat de assistent van de backsite mag gebruiken. Alles wat hier niet staat,
 * is geweigerd: wachtwoorden, rollen met rechten, Mollie- en mailinstellingen,
 * plugins en aanmelden als iemand anders blijven buiten bereik.
 */
export const ASSISTANT_ROUTES: Rule[] = [
  get('admin/agenda/(overview|calendars|bookings|bookings-range|notification-templates|slots|open-days|closed-days|calendar-month)'),
  get(`admin/agenda/bookings/${ID}(/notifications)?`),
  get(`admin/users/${ID}`),
  get(`admin/briefs(/${ID}(/matching-summary)?)?`),
  get('admin/tryout-modeshow/(registrations|tryout-role-models|coupons)'),
  get('admin/open-modellendag'),
  get(`admin/modeshow-tickets/(events|orders|claims)(/${ID})?`),
  get('admin/analytics/(dashboard|model-logins)'),
  get('admin/(reviews|subscriptions|audit-logs|portfolio-delivery)'),
  get('admin/premium/overview'),
  get(`admin/comms/(roles|lists|lists/options|lists/${ID}|campaigns|campaigns/${ID}(/status)?|diagnose)`),
  get(`admin/push/(lists|campaigns|campaigns/${ID}|devices-overview)`),
  get('admin/testshoot/(feedbacks|models)'),

  write('PATCH', `admin/agenda/bookings/${ID}`, ['status', 'name', 'firstname', 'lastname', 'email', 'phone', 'calendarId', 'slotDate', 'startTime', 'endTime', 'notifyCancelEmail', 'notifyCancelSms', 'notifyUpdateEmail', 'notifyUpdateSms']),
  write('DELETE', `admin/agenda/bookings/${ID}`),
  write('POST', 'admin/agenda/manual-booking'),
  write('POST', `admin/agenda/bookings/${ID}/send-template`),
  write('POST', 'admin/agenda/(open-days|closed-days)'),
  write('DELETE', `admin/agenda/(open-days|closed-days)/${ID}`),
  write('POST', 'admin/briefs'),
  write('PATCH', `admin/briefs/${ID}`),
  write('DELETE', `admin/briefs/${ID}`),
  write('POST', `admin/briefs/${ID}/email-contract-pdf`),
  write('PATCH', `admin/briefs/model-responses/${ID}`, ['status']),
  write('DELETE', `admin/briefs/model-responses/${ID}`),
  write('POST', 'admin/comms/preview'),
  write('POST', 'admin/comms/send'),
  write('POST', 'admin/comms/test-send', ['email', 'subject', 'htmlBody', 'displayName']),
  write('POST', 'admin/comms/record-sim', ['name', 'smsBody', 'recipients']),
  write('POST', `admin/comms/lists/${ID}/entries`, ['email', 'phone', 'displayName', 'userId']),
  write('POST', `admin/comms/campaigns/${ID}/(process-batch|retry-failed)`),
  write('POST', 'admin/comms/campaigns/delete', ['ids']),
  write('DELETE', `admin/comms/campaigns/${ID}`),
  write('POST', 'admin/push/broadcast', ['title', 'body', 'audienceKind', 'listId', 'userIds']),
  write('POST', 'admin/tryout-modeshow/(mail|push)'),
  write('POST', `admin/tryout-modeshow/registrations/${ID}/reset`),
  write('PATCH', `admin/tryout-modeshow/registrations/${ID}`, ['interestStatus']),
  write('DELETE', `admin/tryout-modeshow/registrations/${ID}`),
  write('PATCH', `admin/reviews/${ID}`, ['approved', 'visible']),
  write('POST', `admin/modeshow-tickets/orders/${ID}/resend`),
];

/** Alleen lezen, ook al is het een POST. */
const HARMLESS = /^admin\/comms\/preview$/;

export function checkRoute(method: string, rawPath: string, body: unknown): { path: string; write: boolean } | null {
  const path = rawPath.replace(/^\/+/, '');
  if (!/^[A-Za-z0-9/_-]+$/.test(path)) return null;
  const rule = ASSISTANT_ROUTES.find((r) => r.method === method && r.path.test(path));
  if (!rule) return null;
  if (rule.fields) {
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    if (keys.some((k) => !rule.fields!.includes(k))) return null;
  }
  return { path, write: method !== 'GET' && !HARMLESS.test(path) };
}
