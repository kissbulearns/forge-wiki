import type * as http from 'node:http';

/**
 * A tiny simulated Salesforce org for the demo and tests (structure only, invented). It is deliberately a
 * little different from the demo documentation, so the live check has something to find:
 *   - LE_Status__c has a value "Cancelled" that the documents never mention (mismatch);
 *   - LE_Checked_In_At__c is documented but does not exist in the org (missing).
 */

export const DEMO_SF_TOKEN = 'demo-sf-access-token';
export const DEMO_SF_CLIENT = { id: 'demo-client-id', secret: 'demo-client-secret' };

const f = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, label: name.replace(/^LE_|__c$/g, '').replace(/_/g, ' '), type, referenceTo: [], picklistValues: [], ...extra });
const pick = (vals: string[]) => ({ picklistValues: vals.map((value) => ({ value, active: true })) });

const ORG: Record<string, any> = {
  LE_Event__c: {
    name: 'LE_Event__c',
    label: 'Event',
    fields: [f('Id', 'id'), f('Name', 'string'), f('LE_Budget__c', 'currency'), f('LE_Status__c', 'picklist', pick(['Draft', 'Submitted', 'Approved', 'Closed', 'Cancelled'])), f('LE_Start_Date__c', 'datetime')],
    recordTypeInfos: [{ name: 'In-Person', master: false }, { name: 'Virtual', master: false }, { name: 'Advisory Panel', master: false }, { name: 'Master', master: true }],
  },
  LE_Attendee__c: {
    name: 'LE_Attendee__c',
    label: 'Attendee',
    fields: [f('Id', 'id'), f('Name', 'string'), f('LE_Event__c', 'reference', { referenceTo: ['LE_Event__c'] }), f('LE_Attendance_Status__c', 'picklist', pick(['Invited', 'Accepted', 'Attended', 'No Show']))],
    recordTypeInfos: [{ name: 'Master', master: true }],
  },
  LE_Approval_Threshold__mdt: { name: 'LE_Approval_Threshold__mdt', label: 'Approval Threshold', fields: [f('DeveloperName', 'string'), f('LE_Amount__c', 'currency')], recordTypeInfos: [] },
};

/** Handles /sf/... requests. Returns false when the path is not a Salesforce path. */
export function handleSalesforce(req: http.IncomingMessage, url: URL, res: http.ServerResponse, body: string): boolean {
  if (!url.pathname.startsWith('/sf/')) return false;
  const p = url.pathname.slice(3);
  const json = (status: number, v: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(v));
  };
  if (p === '/services/oauth2/token' && req.method === 'POST') {
    const q = new URLSearchParams(body);
    if (q.get('grant_type') === 'client_credentials' && q.get('client_id') === DEMO_SF_CLIENT.id && q.get('client_secret') === DEMO_SF_CLIENT.secret) json(200, { access_token: DEMO_SF_TOKEN, token_type: 'Bearer' });
    else json(400, { error: 'invalid_client' });
    return true;
  }
  if (req.method !== 'GET') return void json(405, [{ errorCode: 'METHOD_NOT_ALLOWED' }]), true;
  if (req.headers.authorization !== `Bearer ${DEMO_SF_TOKEN}`) return void json(401, [{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }]), true;
  if (p === '/services/data/v60.0/limits') return void json(200, { DailyApiRequests: { Max: 15000, Remaining: 14999 } }), true;
  const m = /^\/services\/data\/v60\.0\/sobjects\/([A-Za-z0-9_]+)\/describe$/.exec(p);
  if (m) return void (ORG[m[1]] ? json(200, ORG[m[1]]) : json(404, [{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }])), true;
  if (p === '/services/data/v60.0/tooling/query') {
    const q = url.searchParams.get('q') ?? '';
    if (/FROM ApexTrigger/i.test(q)) return void json(200, { records: [{ Name: 'LE_AttendeeTrigger', TableEnumOrId: 'LE_Attendee__c' }] }), true;
    if (/FROM FlowDefinitionView/i.test(q)) return void json(200, { records: [{ ApiName: 'LE_Event_Approval', TriggerObjectOrEventLabel: 'LE_Event__c' }] }), true;
    return void json(400, [{ errorCode: 'MALFORMED_QUERY' }]), true;
  }
  json(404, [{ errorCode: 'NOT_FOUND' }]);
  return true;
}
