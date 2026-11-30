// Spec 057 P0-3 (docs/04-api/openapi/space-activities.yaml): space activities and group chat, step 1. The server decides
// who may see or do what; a share or a summary sends (session, turn) only — never reply text.
import type { SpaceActivitiesComponents } from '@guling/contracts';
import { request } from './client.ts';

type S = SpaceActivitiesComponents['schemas'];
export type Activity = S['Activity'];
export type ActivityKind = S['Kind'];
export type ActivityRole = S['Role'];
export type ActivityMember = S['ActivityMember'];
export type ActivityMessage = S['Message'];
export type SpacePerson = S['SpacePerson'];
export type ActivitySummary = S['Summary'];
export type ShareTurn = { seq: number; prompt: string; preview: string };

const enc = encodeURIComponent;

export const ACTIVITY_KIND_TEXT: Record<ActivityKind, string> = { mdt: 'MDT', qc: '质控', nursing: '护理质量', custom: '其他' };
/** The only session purpose a share may come from (the server checks the same; QC activities are quality audits). */
export const activityPurpose = (kind: ActivityKind): 'clinical' | 'qc_audit' => (kind === 'qc' ? 'qc_audit' : 'clinical');
export const ACTIVITY_ROLE_TEXT: Record<ActivityRole, string> = { lead: 'LEAD', secretary: '秘书长', member: '成员' };

export const activities = {
  people: (spaceId: string) => request<{ people: SpacePerson[] }>('GET', `/api/spaces/${enc(spaceId)}/people`),
  list: (spaceId: string) => request<{ activities: Activity[] }>('GET', `/api/spaces/${enc(spaceId)}/activities`),
  create: (spaceId: string, input: { title: string; kind: ActivityKind; leadMemberId: string; secretaryMemberId: string; memberIds: string[] }) => request<Activity>('POST', `/api/spaces/${enc(spaceId)}/activities`, input),
  favorites: (spaceId: string) => request<{ messages: ActivityMessage[] }>('GET', `/api/spaces/${enc(spaceId)}/activity-favorites`),
  get: (id: string) => request<{ activity: Activity; members: ActivityMember[] }>('GET', `/api/activities/${enc(id)}`),
  invite: (id: string, memberIds: string[]) => request<{ added: number }>('POST', `/api/activities/${enc(id)}/members`, { memberIds }),
  close: (id: string) => request<Activity>('POST', `/api/activities/${enc(id)}/close`),
  messages: (id: string, after = 0) => request<{ messages: ActivityMessage[] }>('GET', `/api/activities/${enc(id)}/messages?after=${after}`),
  post: (id: string, text: string) => request<ActivityMessage>('POST', `/api/activities/${enc(id)}/messages`, { text }),
  share: (id: string, sessionId: string, seq: number) => request<ActivityMessage>('POST', `/api/activities/${enc(id)}/shares`, { sessionId, seq }),
  shareCandidates: (id: string, sessionId: string) => request<{ turns: ShareTurn[] }>('GET', `/api/activities/${enc(id)}/share-candidates?sessionId=${enc(sessionId)}`),
  summary: (id: string) => request<ActivitySummary>('GET', `/api/activities/${enc(id)}/summary`),
  requestSummary: (id: string) => request<{ sessionId: string }>('POST', `/api/activities/${enc(id)}/summary`),
  publishSummary: (id: string) => request<ActivityMessage>('POST', `/api/activities/${enc(id)}/summary/publish`),
  favorite: (id: string, on: boolean) => request<void>(on ? 'PUT' : 'DELETE', `/api/activities/${enc(id)}/favorite`),
  favoriteMessage: (id: string, messageId: string, on: boolean) => request<void>(on ? 'PUT' : 'DELETE', `/api/activities/${enc(id)}/messages/${enc(messageId)}/favorite`),
};

/** Space members grouped by org unit (unassigned last), for the left column and the invite picker. Pure (tested). */
export function groupPeople(people: readonly SpacePerson[]): { unit: string; people: SpacePerson[] }[] {
  const groups = new Map<string, SpacePerson[]>();
  for (const p of people) {
    const k = p.orgUnitName ?? '未分配科室';
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups].map(([unit, list]) => ({ unit, people: list })).toSorted((a, b) => (a.unit === '未分配科室' ? 1 : b.unit === '未分配科室' ? -1 : a.unit.localeCompare(b.unit, 'zh')));
}
