import { Alert, Button, Form, Input } from 'antd';
import { useState } from 'react';
import { ApiError, api, type Me } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';

/** AC1: tenant code, account, password; the server sets the HttpOnly cookie. */
export function Login({ onLoggedIn }: { onLoggedIn(me: Me): void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (v: { tenantCode: string; login: string; password: string }) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.login(v.tenantCode.trim(), v.login.trim(), v.password);
      onLoggedIn(await api.me());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="gl-login">
      <div className="gl-login-card">
        <div className="gl-seal" aria-hidden>
          古灵
          <br />
          本院
        </div>
        <h1>{zh.login.title}</h1>
        <p className="gl-meta" style={{ marginTop: 0 }}>
          {zh.login.hint}
        </p>
        <Form layout="vertical" onFinish={(v) => void submit(v as { tenantCode: string; login: string; password: string })} requiredMark={false}>
          <Form.Item label={zh.login.tenant} name="tenantCode" rules={[{ required: true, message: `请输入${zh.login.tenant}` }]}>
            <Input autoComplete="organization" />
          </Form.Item>
          <Form.Item label={zh.login.account} name="login" rules={[{ required: true, message: `请输入${zh.login.account}` }]}>
            <Input autoComplete="username" />
          </Form.Item>
          <Form.Item label={zh.login.password} name="password" rules={[{ required: true, message: `请输入${zh.login.password}` }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} /> : null}
          <Button type="primary" htmlType="submit" block loading={busy}>
            {zh.login.submit}
          </Button>
        </Form>
      </div>
    </div>
  );
}
