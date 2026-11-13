import { Alert, Form, Modal, Radio, Select } from 'antd';
import { useState } from 'react';
import { ApiError, api, type Purpose, type Session } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';

/** AC4: purpose (default clinical); preset only "default" and not sent (step 6.2). */
export function NewSessionDialog(props: { open: boolean; spaceId: string; onCreated(s: Session): void; onCancel(): void }) {
  const [purpose, setPurpose] = useState<Purpose>('clinical');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      props.onCreated(await api.createSession(props.spaceId, purpose));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={props.open} title={<span className="gl-serif">{zh.newSession}</span>} okText={zh.create} cancelText={zh.cancel} confirmLoading={busy} onOk={() => void submit()} onCancel={props.onCancel} destroyOnHidden>
      <Form layout="vertical">
        <Form.Item label="用途">
          <Radio.Group value={purpose} onChange={(e) => setPurpose(e.target.value as Purpose)}>
            {(['clinical', 'qc_audit', 'research'] as const).map((p) => (
              <Radio.Button key={p} value={p}>
                {zh.purpose[p]}
              </Radio.Button>
            ))}
          </Radio.Group>
        </Form.Item>
        <Form.Item label="Preset">
          <Select value="default" options={[{ value: 'default', label: zh.presetDefault }]} disabled />
        </Form.Item>
      </Form>
      {error ? <Alert type="error" showIcon title={error} /> : null}
    </Modal>
  );
}
