import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { validateAppConfig } from '../../js/core/appConfig.js';

const base = { mode: 'remote', region: 'us-east-1', apiUrl: 'https://abc.lambda-url.us-east-1.on.aws/',
  cognito: { domain: 'https://x.auth.us-east-1.amazoncognito.com', clientId: 'abc123', redirectUri: 'https://d1.cloudfront.net/', scopes: ['openid'] } };

test('v4.7: con userPoolId e idpEndpoint de Cognito → modo integrado', () => {
  const c = validateAppConfig({ ...base, cognito: { ...base.cognito, userPoolId: 'us-east-1_AbC123', idpEndpoint: 'https://cognito-idp.us-east-1.amazonaws.com/' } });
  assert.equal(c.loginMode, 'integrated');
  assert.equal(c.cognito.idpEndpoint, 'https://cognito-idp.us-east-1.amazonaws.com/');
});

test('sin datos del formulario o con loginMode=hosted → sólo la página de Amazon (como v4.6)', () => {
  assert.equal(validateAppConfig(base).loginMode, 'hosted');
  const c = validateAppConfig({ ...base, loginMode: 'hosted', cognito: { ...base.cognito, userPoolId: 'us-east-1_AbC123', idpEndpoint: 'https://cognito-idp.us-east-1.amazonaws.com/' } });
  assert.equal(c.loginMode, 'hosted');
});

test('rechaza un idpEndpoint que no sea Cognito, sin HTTPS o un userPoolId raro', () => {
  const bad = (cog) => assert.throws(() => validateAppConfig({ ...base, cognito: { ...base.cognito, userPoolId: 'us-east-1_AbC123', ...cog } }));
  bad({ idpEndpoint: 'https://evil.example.com/' });
  bad({ idpEndpoint: 'https://cognito-idp.us-east-1.amazonaws.com.evil.com/' });
  bad({ idpEndpoint: 'http://cognito-idp.us-east-1.amazonaws.com/' });
  bad({ idpEndpoint: 'https://cognito-idp.us-east-1.amazonaws.com/', userPoolId: 'nada' });
});

test('generate-app-config añade userPoolId, idpEndpoint y loginMode (LOGIN_MODE=hosted para volver atrás)', () => {
  const outputs = { Stacks: [{ Outputs: [
    ['SiteUrl', 'https://d1.cloudfront.net/'], ['ApiUrl', 'https://abc.lambda-url.us-east-1.on.aws/'], ['UserPoolClientId', 'abc123'],
    ['UserPoolId', 'us-east-1_AbC123'], ['CognitoDomain', 'https://x.auth.us-east-1.amazoncognito.com'], ['Region', 'us-east-1'],
  ].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
  const run = (env = {}) => JSON.parse(execFileSync('node', ['infra/scripts/generate-app-config.mjs'], { input: JSON.stringify(outputs), env: { ...process.env, ...env } }).toString());
  const c = run();
  assert.equal(c.cognito.userPoolId, 'us-east-1_AbC123');
  assert.equal(c.cognito.idpEndpoint, 'https://cognito-idp.us-east-1.amazonaws.com/');
  assert.equal(c.loginMode, 'integrated');
  assert.equal(run({ LOGIN_MODE: 'hosted' }).loginMode, 'hosted');
  assert.ok(validateAppConfig(c));
});
