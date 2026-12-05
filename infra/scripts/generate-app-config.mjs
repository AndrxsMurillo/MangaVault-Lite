#!/usr/bin/env node
/**
 * Genera app-config.json (configuración PÚBLICA del navegador) a partir de las salidas
 * del stack de CloudFormation. No llama a AWS: recibe el JSON que devuelve
 *   aws cloudformation describe-stacks --stack-name mangavault --output json
 * por la entrada estándar o como archivo.
 *
 * Uso:
 *   aws cloudformation describe-stacks --stack-name mangavault --output json \
 *     | node infra/scripts/generate-app-config.mjs > dist/app-config.json
 *   node infra/scripts/generate-app-config.mjs salidas.json > dist/app-config.json
 *
 * Sólo incluye identificadores públicos. Si algo parece un secreto, se niega a escribirlo.
 */
import { readFileSync } from 'node:fs';
import { validateAppConfig } from '../../js/core/appConfig.js';

const raw = readFileSync(process.argv[2] ?? 0, 'utf8');
const doc = JSON.parse(raw);
const outputs = Object.fromEntries((doc.Stacks?.[0]?.Outputs ?? doc.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
const need = ['SiteUrl', 'ApiUrl', 'UserPoolClientId', 'UserPoolId', 'CognitoDomain', 'Region'];
const missing = need.filter((k) => !outputs[k]);
if (missing.length) {
  console.error(`Faltan salidas del stack: ${missing.join(', ')}`);
  process.exit(1);
}

const config = {
  mode: 'remote',
  region: outputs.Region,
  apiUrl: outputs.ApiUrl.replace(/\/$/, ''),
  cognito: {
    domain: outputs.CognitoDomain,
    clientId: outputs.UserPoolClientId,
    redirectUri: outputs.SiteUrl,
    logoutUri: outputs.SiteUrl,
    scopes: ['openid', 'email'],
    // v4.7: formulario integrado (API pública de Cognito con SRP)
    userPoolId: outputs.UserPoolId,
    idpEndpoint: `https://cognito-idp.${outputs.Region}.amazonaws.com/`,
  },
  // LOGIN_MODE=hosted vuelve a la página de Amazon sin redesplegar la plantilla
  loginMode: process.env.LOGIN_MODE === 'hosted' ? 'hosted' : 'integrated',
};

// La misma validación que hace la app al arrancar (HTTPS, sin secretos).
validateAppConfig(config);
if (/secret|password|AKIA[0-9A-Z]{16}/i.test(JSON.stringify(config))) {
  console.error('La configuración parece contener un secreto: no se genera.');
  process.exit(1);
}
process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
