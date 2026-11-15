// Spec 017 AC12–AC15: break-glass in a session — start dialog, red banner with countdown, "used" mark, end suggestion.
// The reason is L3 free text: it is sent in the request body only and never logged, stored or put in a URL here.
import { Alert, Button, Form, Input, InputNumber, Modal, Tag, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, type MySpace, type Session } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import { mmss, useNow } from './time.ts';

export const REASON_MIN = 10;
export const REASON_MAX = 500;

/** Display condition only (design: workbench); the server decides every start. */
export function canOfferBreakGlass(session: Session, space: MySpace | undefined): boolean {
  return (
    space !== undefined &&
    session.status === 'active' &&
    session.purpose === 'clinical' &&
    space.breakGlassMaxMinutes > 0 &&
    space.defaultScope === 'own' &&
    space.grantExpiresAt === null
  );
}

export function BreakGlassDialog(props: { open: boolean; sessionId: string; maxMinutes: number; onCancel(): void; onStarted(): void }) {
  const [reason, setReason] = useState('');
  const [minutes, setMinutes] = useState<number | null>(Math.min(15, props.maxMinutes));
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const trimmed = reason.trim();
  const valid = trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX && minutes !== null && minutes >= 1 && minutes <= props.maxMinutes;
  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.startBreakGlass(props.sessionId, trimmed, minutes);
      setReason('');
      props.onStarted();
    } catch (e) {
      // 403 / 409 / 429 / 400 / 503: the server's message is safe to show and never echoes the reason.
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={props.open}
      title={<span className="gl-serif">{zh.breakGlass.title}</span>}
      okText={zh.breakGlass.confirm}
      okButtonProps={{ danger: true, disabled: !valid }}
      cancelText={zh.cancel}
      confirmLoading={busy}
      onOk={() => void submit()}
      onCancel={props.onCancel}
      destroyOnHidden
    >
      <p className="gl-meta">{zh.breakGlass.intro}</p>
      <Form layout="vertical">
        <Form.Item label={zh.breakGlass.reason} htmlFor="break-glass-reason" extra={zh.breakGlass.reasonHint} required>
          <Input.TextArea id="break-glass-reason" value={reason} minLength={REASON_MIN} maxLength={REASON_MAX} showCount autoSize={{ minRows: 3, maxRows: 6 }} onChange={(e) => setReason(e.target.value)} />
        </Form.Item>
        <Form.Item label={zh.breakGlass.minutes} htmlFor="break-glass-minutes" extra={zh.breakGlass.cap(props.maxMinutes)} required>
          <InputNumber id="break-glass-minutes" min={1} max={props.maxMinutes} precision={0} value={minutes} onChange={(v) => setMinutes(typeof v === 'number' ? v : null)} />
        </Form.Item>
      </Form>
      {error ? <Alert type="error" showIcon title={error} data-testid="break-glass-error" /> : null}
    </Modal>
  );
}

/** Red banner while break-glass is active: "紧急访问中 · 剩余 mm:ss · 结束紧急访问". Hidden once expired by the clock. */
export function BreakGlassBanner(props: { expiresAt: string; now: number; onEnd(): void; ending: boolean }) {
  const left = Date.parse(props.expiresAt) - props.now;
  if (!(left > 0)) return null;
  return (
    <div className="gl-break-glass" role="alert" data-testid="break-glass-banner">
      <span>{zh.breakGlass.active}</span>
      <span>·</span>
      <span className="gl-countdown" data-testid="break-glass-countdown">
        {zh.breakGlass.remaining(mmss(left))}
      </span>
      <span style={{ flex: 1 }} />
      <Button size="small" ghost loading={props.ending} onClick={props.onEnd}>
        {zh.breakGlass.end}
      </Button>
    </div>
  );
}

/**
 * Session-level break-glass controls: start button and "used" mark (`actions`, for the session header), banner and
 * new-session suggestion (`banner`, below it). `current` comes from the latest session event, else the session record.
 */
export function useBreakGlass(props: {
  session: Session;
  space: MySpace | undefined;
  current: { id: string; expiresAt: string } | null;
  used: boolean;
  /** Changes on every start / end, so a dismissed suggestion returns after the next break-glass. */
  epoch: number;
  onChanged(): void;
  onNewSession(): void;
}) {
  const { session, space, current } = props;
  const [starting, setStarting] = useState(false);
  const [ending, setEnding] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const now = useNow(1000, current !== null);
  const active = current !== null && Date.parse(current.expiresAt) > now;
  const end = async () => {
    setEnding(true);
    try {
      await api.endBreakGlass(session.id);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setEnding(false);
      props.onChanged();
    }
  };
  const suggestionKey = `${session.id}:${props.epoch}`;
  const suggest = props.used && !active && session.status === 'active' && dismissed !== suggestionKey;
  return {
    actions: (
      <>
        {props.used ? (
          <Tag color="red" data-testid="break-glass-used">
            {zh.breakGlass.used}
          </Tag>
        ) : null}
        {!active && canOfferBreakGlass(session, space) ? (
          <Button size="small" danger onClick={() => setStarting(true)}>
            {zh.breakGlass.start}
          </Button>
        ) : null}
        {starting && space ? (
          <BreakGlassDialog
            open
            sessionId={session.id}
            maxMinutes={space.breakGlassMaxMinutes}
            onCancel={() => setStarting(false)}
            onStarted={() => {
              setStarting(false);
              props.onChanged();
            }}
          />
        ) : null}
      </>
    ),
    banner: (
      <>
        {active ? <BreakGlassBanner expiresAt={current.expiresAt} now={now} ending={ending} onEnd={() => void end()} /> : null}
        {suggest ? (
          <Alert
            type="warning"
            showIcon
            closable
            banner
            data-testid="break-glass-ended"
            title={zh.breakGlass.endedTitle}
            description={zh.breakGlass.endedHint}
            action={
              <Button size="small" type="primary" onClick={props.onNewSession}>
                {zh.newSession}
              </Button>
            }
            onClose={() => setDismissed(suggestionKey)}
          />
        ) : null}
      </>
    ),
  };
}
