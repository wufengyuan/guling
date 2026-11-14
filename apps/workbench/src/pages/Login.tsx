import { Alert, Button, Divider, Form, Input } from 'antd';
import { useEffect, useState } from 'react';
import { ApiError, api, type Me } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';

type LoginForm = { tenantCode: string; login: string; password: string };

/** The server sends every failed sign-in through the organisation's IdP back here with a fixed code (spec 016). */
const ssoFailedInUrl = () => new URLSearchParams(window.location.search).get('error') === 'sso-failed';

/** AC1: tenant code, account, password; the server sets the HttpOnly cookie. Spec 016: sign-in through the organisation's IdP. */
export function Login({ onLoggedIn }: { onLoggedIn(me: Me): void }) {
  const [form] = Form.useForm<LoginForm>();
  // Only the fixed code is recognised; nothing from the URL is shown.
  const [ssoFailed] = useState(ssoFailedInUrl);
  const [error, setError] = useState<string | undefined>(() => (ssoFailed ? zh.login.ssoFailed : undefined));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // Shown once: drop the code so a reload or the next visit to this page starts clean.
    if (ssoFailed) window.history.replaceState(window.history.state, '', window.location.pathname);
  }, [ssoFailed]);
  const submit = async (v: LoginForm) => {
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
  // A top-level navigation, not a form submit: the edge CSP's form-action 'self' blocks a form redirected to the IdP.
  const ssoLogin = async () => {
    setError(undefined);
    const tenantError = `请输入${zh.login.tenant}`;
    let code: string;
    try {
      code = ((await form.validateFields(['tenantCode'])).tenantCode ?? '').trim();
    } catch {
      return; // the field shows the validation message
    }
    if (code === '') {
      form.setFields([{ name: 'tenantCode', errors: [tenantError] }]);
      return;
    }
    window.location.assign(`/api/auth/oidc/${encodeURIComponent(code)}/start`);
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
        <Form form={form} layout="vertical" onFinish={(v) => void submit(v)} requiredMark={false}>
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
          <Divider plain style={{ margin: '12px 0' }}>
            <span className="gl-meta">{zh.login.or}</span>
          </Divider>
          <Button htmlType="button" block disabled={busy} onClick={() => void ssoLogin()}>
            {zh.login.sso}
          </Button>
        </Form>
      </div>
    </div>
  );
}
