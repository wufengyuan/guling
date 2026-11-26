// Spec 042 2026-11-23 (DSH reference screenshots): the new-session landing — logo and tagline, the space ("工作区") and
// purpose pickers above a large composer. Sending creates the session (applying pending plugin changes first, with the
// progress shown) and sends the first message. "更多选项…" opens the full dialog (agent preset, draft plugins).
import { Sender } from '@ant-design/x';
import { Alert, Button, Select, Tag, message } from 'antd';
import { useState, type ClipboardEvent, type DragEvent } from 'react';
import { ApiError, api, type Me, type Purpose, type Session } from '../api/client.ts';
import { IconLogo } from '../components/icons.tsx';
import { ImageChips, imageFilesOf, usePendingImages } from '../components/ComposerImages.tsx';
import { formatUntil } from '../components/time.ts';
import { zh } from '../i18n/zh.ts';
import { useCreateSession } from './useCreateSession.ts';

export function Landing(props: { me: Me; spaceId: string; now: number; onSpace(id: string): void; onCreated(s: Session): void; onOptions(): void }) {
  const space = props.me.spaces.find((s) => s.id === props.spaceId);
  const [purpose, setPurpose] = useState<Purpose>((space?.defaultPurpose ?? 'clinical') as Purpose);
  const [text, setText] = useState('');
  const [sendError, setSendError] = useState<string>();
  const creation = useCreateSession(props.spaceId);
  // Spec 052: pasted or dropped images go with the first message.
  const pending = usePendingImages();
  const addImages = (files: readonly File[]) => {
    if (files.length === 0) return false;
    const problems = pending.add(files);
    if (problems.length > 0) void message.warning(problems.join('；'));
    return true;
  };
  const onPaste = (e: ClipboardEvent) => {
    if (addImages(imageFilesOf(e.clipboardData))) e.preventDefault();
  };
  const onDrop = (e: DragEvent) => {
    if (addImages(imageFilesOf(e.dataTransfer))) e.preventDefault();
  };
  const submit = async (value: string) => {
    if ((value.trim() === '' && pending.images.length === 0) || creation.busy) return;
    setSendError(undefined);
    const s = await creation.create(purpose);
    if (s === undefined) return;
    try {
      await api.send(s.id, value, await pending.payload());
      setText('');
      pending.clear();
    } catch (e) {
      setSendError(e instanceof ApiError ? e.message : String(e));
    }
    props.onCreated(s);
  };
  return (
    <div className="gl-landing" data-testid="landing">
      <div className="gl-landing-inner">
        <div className="gl-landing-hero">
          <IconLogo size={36} />
          <span>{zh.product}</span>
        </div>
        <div className="gl-landing-sub">{zh.shell.tagline}</div>
        <div className="gl-landing-pickers">
          <Select
            data-testid="space-select"
            aria-label={zh.space}
            variant="borderless"
            value={props.spaceId}
            style={{ minWidth: 140 }}
            options={props.me.spaces.map((s) => ({ value: s.id, label: s.grantExpiresAt ? `${s.name}（${zh.grant.temporary(formatUntil(s.grantExpiresAt, props.now))}）` : s.name }))}
            onChange={(v) => props.onSpace(v)}
          />
          <Select
            aria-label={zh.purposeLabel}
            data-testid="landing-purpose"
            variant="borderless"
            value={purpose}
            style={{ minWidth: 120 }}
            title={zh.shell.purposeHint}
            options={(['clinical', 'qc_audit', 'research'] as const).map((p) => ({ value: p, label: zh.purpose[p] }))}
            onChange={(v) => setPurpose(v)}
          />
          {space?.grantExpiresAt ? (
            <Tag color="gold" data-testid="grant-expiry">
              {zh.grant.temporary(formatUntil(space.grantExpiresAt, props.now))}
            </Tag>
          ) : null}
          <span style={{ flex: 1 }} />
          <Button type="link" size="small" onClick={props.onOptions} data-testid="landing-options">
            {zh.shell.landingOptions}
          </Button>
        </div>
        <div onPasteCapture={onPaste} onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()} onDrop={onDrop}>
          <Sender
            value={text}
            onChange={(v) => setText(v)}
            onSubmit={(v) => void submit(v)}
            loading={creation.busy}
            placeholder={zh.shell.landingPlaceholder}
            autoSize={{ minRows: 3, maxRows: 8 }}
            header={pending.images.length > 0 ? <ImageChips images={pending.images} onRemove={pending.remove} /> : undefined}
          />
        </div>
        {creation.progress !== undefined ? <Alert style={{ marginTop: 12 }} type="info" showIcon title={creation.progress} data-testid="create-progress" /> : null}
        {creation.error !== undefined ? <Alert style={{ marginTop: 12 }} type="error" showIcon title={creation.error} /> : null}
        {sendError !== undefined ? <Alert style={{ marginTop: 12 }} type="error" showIcon title={sendError} /> : null}
      </div>
    </div>
  );
}
