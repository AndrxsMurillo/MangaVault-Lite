#!/usr/bin/env python3
"""
Validación ESTÁTICA de infra/template.yaml de MangaVault Lite (no contacta con AWS, no despliega nada).

Comprueba:
  • que el YAML se interpreta con las etiquetas de CloudFormation (!Ref, !Sub, !GetAtt…);
  • que toda referencia apunta a un parámetro, recurso o pseudoparámetro existente;
  • que no hay dependencias circulares entre recursos;
  • las reglas de seguridad y coste heredadas de la Fase 3 (registro público desactivado, MFA,
    buckets privados, sin secretos, IAM de mínimo privilegio, presupuesto, etc.) y las de
    Lite (sin DynamoDB; estado en S3 sólo con escrituras condicionales);
  • que la plantilla y el código del backend están de acuerdo (variables de entorno,
    manejador exportado, permisos para cada operación del SDK que se usa).

Uso: python3 infra/validate_template.py [ruta/template.yaml]
Si `cfn-lint` o `sam validate --lint` están instalados, conviene ejecutarlos además
(ver docs/DEPLOYMENT.md); no son necesarios para esta validación.
"""
import os
import re
import sys

import yaml

# La consola de Windows (cp1252) no imprime ≤, → o ✓: forzar UTF-8 en la salida.
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "infra", "template.yaml")


class Tag:
    def __init__(self, tag, value):
        self.tag, self.value = tag, value

    def __repr__(self):
        return f"!{self.tag} {self.value!r}"


def _ctor(tag):
    def f(loader, node):
        if isinstance(node, yaml.ScalarNode):
            v = loader.construct_scalar(node)
        elif isinstance(node, yaml.SequenceNode):
            v = loader.construct_sequence(node, deep=True)
        else:
            v = loader.construct_mapping(node, deep=True)
        return Tag(tag, v)
    return f


class CfnLoader(yaml.SafeLoader):
    pass


for t in ["Ref", "Sub", "GetAtt", "If", "Not", "Equals", "And", "Or", "Join", "Select", "Split",
          "FindInMap", "ImportValue", "GetAZs", "Base64", "Cidr", "Condition"]:
    CfnLoader.add_constructor(f"!{t}", _ctor(t))

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))


with open(PATH, encoding="utf-8") as f:
    T = yaml.load(f, Loader=CfnLoader)

P = T.get("Parameters", {})
R = T.get("Resources", {})
PSEUDO = {"AWS::AccountId", "AWS::Region", "AWS::Partition", "AWS::StackName", "AWS::StackId",
          "AWS::NoValue", "AWS::URLSuffix", "AWS::NotificationARNs"}
# Recursos que SAM genera a partir de AWS::Serverless::Function (FunctionUrlConfig, rol…)
SAM_IMPLICIT = {f"{n}{suf}": n for n, r in R.items() if r["Type"] == "AWS::Serverless::Function"
                for suf in ("Url", "Role", "UrlPublicPermissions")}

check("Transform de SAM declarado", T.get("Transform") == "AWS::Serverless-2016-10-31")


# ------------------------------------------------------------------ referencias y ciclos
def walk(node, owner, refs, errors):
    if isinstance(node, Tag):
        if node.tag == "Ref":
            name = node.value
            if name not in P and name not in R and name not in PSEUDO and name not in SAM_IMPLICIT:
                errors.append(f"{owner}: !Ref {name} no existe")
            if name in R:
                refs.add(name)
        elif node.tag == "GetAtt":
            target = node.value.split(".")[0] if isinstance(node.value, str) else node.value[0]
            if target not in R and target not in SAM_IMPLICIT:
                errors.append(f"{owner}: !GetAtt {target} no existe")
            if target in R:
                refs.add(target)
            if target in SAM_IMPLICIT:
                refs.add(SAM_IMPLICIT[target])
        elif node.tag == "Sub":
            tpl = node.value if isinstance(node.value, str) else node.value[0]
            local = set(node.value[1].keys()) if isinstance(node.value, list) else set()
            for var in re.findall(r"\$\{([^}!]+)\}", tpl):
                base = var.split(".")[0]
                if var in local or base in local:
                    continue
                if var in P or var in PSEUDO or base in R or base in SAM_IMPLICIT:
                    if base in R:
                        refs.add(base)
                    if base in SAM_IMPLICIT:
                        refs.add(SAM_IMPLICIT[base])
                else:
                    errors.append(f"{owner}: ${{{var}}} no existe")
            if isinstance(node.value, list):
                walk(node.value[1], owner, refs, errors)
        else:
            walk(node.value, owner, refs, errors)
    elif isinstance(node, dict):
        for v in node.values():
            walk(v, owner, refs, errors)
    elif isinstance(node, list):
        for v in node:
            walk(v, owner, refs, errors)


errors, graph = [], {}
for name, res in R.items():
    refs = set()
    walk(res.get("Properties", {}), name, refs, errors)
    graph[name] = refs - {name}
for name, out in T.get("Outputs", {}).items():
    walk(out, f"Outputs.{name}", set(), errors)
check("Todas las referencias (!Ref, !GetAtt, ${…}) existen", not errors, "; ".join(errors))

cycle = []


def dfs(n, stack, seen):
    if n in stack:
        cycle.append(" → ".join(stack[stack.index(n):] + [n]))
        return
    if n in seen:
        return
    seen.add(n)
    for m in graph.get(n, ()):
        dfs(m, stack + [n], seen)


seen = set()
for n in graph:
    dfs(n, [], seen)
check("Sin dependencias circulares entre recursos", not cycle, "; ".join(cycle))


def of_type(t):
    return {n: r.get("Properties", {}) for n, r in R.items() if r["Type"] == t}


def plain(v):
    return v if not isinstance(v, Tag) else None


# ------------------------------------------------------------------ Cognito
pools = of_type("AWS::Cognito::UserPool")
check("Un único grupo de usuarios de Cognito", len(pools) == 1)
pool = next(iter(pools.values()))
check("Registro público desactivado (AllowAdminCreateUserOnly)", pool.get("AdminCreateUserConfig", {}).get("AllowAdminCreateUserOnly") is True)
# MFA: ON por defecto; el parámetro RequireMfa=false (decisión del propietario) lo desactiva.
mfa, enabled = pool.get("MfaConfiguration"), pool.get("EnabledMfas")
mfa_param = T.get("Parameters", {}).get("RequireMfa", {})
if isinstance(mfa, Tag):
    mfa_ok = (mfa.tag == "If" and mfa.value[1:] == ["ON", "OFF"] and mfa_param.get("Default") == "true"
              and "MfaRequired" in T.get("Conditions", {}))
    tok_ok = isinstance(enabled, Tag) and enabled.tag == "If" and enabled.value[1] == ["SOFTWARE_TOKEN_MFA"]
else:
    mfa_ok, tok_ok = mfa == "ON", enabled == ["SOFTWARE_TOKEN_MFA"]
check("MFA activado por defecto (RequireMfa=true → MfaConfiguration ON)", mfa_ok)
check("MFA por app TOTP, sin SMS", tok_ok)
check("Plan Lite explícito (si se omite, Cognito usa Essentials)", pool.get("UserPoolTier") == "LITE")
check("Contraseña de al menos 12 caracteres", pool.get("Policies", {}).get("PasswordPolicy", {}).get("MinimumLength", 0) >= 12)
clients = of_type("AWS::Cognito::UserPoolClient")
check("Un único cliente de aplicación", len(clients) == 1)
cl = next(iter(clients.values()))
check("Cliente público SIN secreto (GenerateSecret false)", cl.get("GenerateSecret") is False)
check("Sólo flujo Authorization Code (PKCE en el navegador)", cl.get("AllowedOAuthFlows") == ["code"])
check("Flujos del cliente: sólo SRP y refresh (sin USER_PASSWORD_AUTH ni ADMIN_*)", sorted(cl.get("ExplicitAuthFlows", [])) == ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"])
check("Revocación de tokens activada", cl.get("EnableTokenRevocation") is True)
check("No revela si un usuario existe", cl.get("PreventUserExistenceErrors") == "ENABLED")
check("Token de acceso de vida corta (≤ 60 min)", cl.get("AccessTokenValidity", 999) <= 60 and cl.get("TokenValidityUnits", {}).get("AccessToken") == "minutes")
check("URL de retorno HTTPS en CloudFront", all(isinstance(u, Tag) and str(u.value).startswith("https://") for u in cl.get("CallbackURLs", [])))
groups = [g.get("GroupName") for g in of_type("AWS::Cognito::UserPoolGroup").values()]
check("Grupo 'owner' para autorizar la API", "owner" in groups)

# ------------------------------------------------------------------ S3
buckets = of_type("AWS::S3::Bucket")
check("Dos buckets (biblioteca y sitio)", len(buckets) == 2, ", ".join(buckets))
for n, b in buckets.items():
    bpa = b.get("PublicAccessBlockConfiguration", {})
    check(f"{n}: bloqueo de acceso público completo", all(bpa.get(k) is True for k in ("BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets")))
    check(f"{n}: ACL desactivadas (BucketOwnerEnforced)", b.get("OwnershipControls", {}).get("Rules", [{}])[0].get("ObjectOwnership") == "BucketOwnerEnforced")
    check(f"{n}: cifrado en reposo", bool(b.get("BucketEncryption")))
    check(f"{n}: sin alojamiento web público", "WebsiteConfiguration" not in b)
lib = buckets.get("LibraryBucket", {})
check("LibraryBucket: sin versionado (borrado definitivo, sin copias ocultas)", "VersioningConfiguration" not in lib)
rules = lib.get("LifecycleConfiguration", {}).get("Rules", [])
check("LibraryBucket: staging/ caduca en 1 día", any(r.get("Prefix") == "staging/" and r.get("ExpirationInDays") == 1 and r.get("Status") == "Enabled" for r in rules))
check("LibraryBucket: multipart incompletas se abortan", any("AbortIncompleteMultipartUpload" in r for r in rules))
cors = lib.get("CorsConfiguration", {}).get("CorsRules", [])
check("LibraryBucket: CORS limitado al origen de la app (sin '*')", cors and all("*" not in [plain(o) for o in c.get("AllowedOrigins", [])] for c in cors))
check("LibraryBucket: CORS sin DELETE ni POST", all(set(c.get("AllowedMethods", [])) <= {"GET", "PUT", "HEAD"} for c in cors))

policies = of_type("AWS::S3::BucketPolicy")
for n, pol in policies.items():
    st = pol["PolicyDocument"]["Statement"]
    check(f"{n}: deniega conexiones sin TLS", any(s["Effect"] == "Deny" and s.get("Condition", {}).get("Bool", {}).get("aws:SecureTransport") == "false" for s in st))
    public_allow = [s.get("Sid") for s in st if s["Effect"] == "Allow" and s.get("Principal") in ("*", {"AWS": "*"})]
    check(f"{n}: ningún Allow a Principal '*'", not public_allow, str(public_allow))
    for s in st:
        if s["Effect"] == "Allow" and isinstance(s.get("Principal"), dict) and s["Principal"].get("Service") == "cloudfront.amazonaws.com":
            check(f"{n}: CloudFront limitado a SU distribución (AWS:SourceArn)", "AWS:SourceArn" in s.get("Condition", {}).get("StringEquals", {}))

# ------------------------------------------------------------------ CloudFront
dists = of_type("AWS::CloudFront::Distribution")
d = next(iter(dists.values()))["DistributionConfig"]
check("CloudFront: redirige a HTTPS", d["DefaultCacheBehavior"]["ViewerProtocolPolicy"] == "redirect-to-https")
check("CloudFront: acceso al bucket por OAC", all("OriginAccessControlId" in o for o in d["Origins"]))
check("CloudFront: clase de precio 100 (la más barata)", d.get("PriceClass") == "PriceClass_100")
hp = next(iter(of_type("AWS::CloudFront::ResponseHeadersPolicy").values()))["ResponseHeadersPolicyConfig"]["SecurityHeadersConfig"]
csp = str(hp["ContentSecurityPolicy"]["ContentSecurityPolicy"].value)
check("CSP sin 'unsafe-inline' ni 'unsafe-eval'", "'unsafe-inline'" not in csp and "'unsafe-eval'" not in csp)
check("CSP: object-src 'none' y frame-ancestors 'none'", "object-src 'none'" in csp and "frame-ancestors 'none'" in csp)
check("CSP: connect-src sin comodines genéricos de amazonaws.com", "https://*.amazonaws.com" not in csp and "https://*.amazoncognito.com" not in csp)
check("CSP: la API de Cognito (formulario integrado) está permitida sólo en la región", "https://cognito-idp.${AWS::Region}.amazonaws.com" in csp)
check("HSTS activado", hp.get("StrictTransportSecurity", {}).get("AccessControlMaxAgeSec", 0) >= 31536000)
with open(os.path.join(ROOT, "index.html"), encoding="utf-8") as f:
    meta = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', f.read()).group(1)
for directive in ("script-src", "worker-src", "style-src"):
    a = re.search(directive + r" ([^;]+)", meta).group(1).strip()
    b = re.search(directive + r" ([^;]+)", csp).group(1).strip()
    check(f"CSP de CloudFront = CSP de index.html en {directive}", a == b, f"{a!r} vs {b!r}")

# ------------------------------------------------------------------ Lite: sin DynamoDB, estado en S3
check("Lite: sin DynamoDB (ni tablas ni permisos)", not of_type("AWS::DynamoDB::Table") and "dynamodb" not in open(PATH, encoding="utf-8").read().split("Resources:")[1].lower())
libpol = policies["LibraryBucketPolicy"]["PolicyDocument"]["Statement"]
cond = [st for st in libpol if st.get("Sid") == "StateRequiresConditionalWrites"]
check("Lite: state/ sólo admite escrituras condicionales (If-Match / If-None-Match)",
      cond and cond[0]["Effect"] == "Deny" and cond[0]["Action"] == "s3:PutObject"
      and cond[0]["Condition"].get("Null") == {"s3:if-match": "true", "s3:if-none-match": "true"}
      and str(cond[0]["Resource"].value).endswith("/state/*"))
check("Lite: ninguna regla de ciclo de vida borra state/ ni library/",
      not any(str(r.get("Prefix", "")).startswith(("state", "library")) or ("Prefix" not in r and "ExpirationInDays" in r) for r in rules))
# ------------------------------------------------------------------ Lambda
fns = of_type("AWS::Serverless::Function")
check("Una única función", len(fns) == 1)
check("CSP: img-src permite sólo las portadas del bucket concreto", re.search(r"img-src 'self' blob: data: https://\$\{AppName\}-library-", csp) is not None)
fn = next(iter(fns.values()))
glob = T.get("Globals", {}).get("Function", {})
check("Runtime nodejs24.x en arm64", glob.get("Runtime") == "nodejs24.x" and glob.get("Architectures") == ["arm64"])
url = fn.get("FunctionUrlConfig", {})
check("URL de función sin streaming (BUFFERED)", url.get("InvokeMode") == "BUFFERED")
check("URL de función: CORS sólo para el origen de la app", url.get("Cors") and "*" not in [plain(o) for o in url["Cors"].get("AllowOrigins", [])])
check("Concurrencia reservada configurable (frena abusos)", "ReservedConcurrentExecutions" in fn)
check("Tiempo máximo acotado (≤ 300 s)", fn.get("Timeout", 999) <= 300)
perms = of_type("AWS::Lambda::Permission")
check("Permiso lambda:InvokeFunction limitado a la URL de función (requisito desde oct-2025)",
      any(p.get("Action") == "lambda:InvokeFunction" and p.get("InvokedViaFunctionUrl") is True for p in perms.values()))
env = fn.get("Environment", {}).get("Variables", {})
check("La API exige el grupo 'owner'", env.get("REQUIRED_GROUP") == "owner")
check("La API valida el origen", isinstance(env.get("ALLOWED_ORIGIN"), Tag))
check("Ninguna variable de entorno parece un secreto", not [k for k in env if re.search(r"SECRET|PASSWORD|PRIVATE|ACCESS_KEY", k)])

with open(os.path.join(ROOT, "backend", "src", "handler.mjs"), encoding="utf-8") as f:
    handler_src = f.read()
needed = set(re.findall(r"env\.([A-Z_]+)", handler_src)) - {"AWS_REGION", "ISSUER_URL", "JWKS_URL", "ALLOW_INSECURE_LOCAL",
                                                         "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"}  # las pone Lambda (rol temporal)
missing = sorted(needed - set(env))
check("Todas las variables que lee el backend están en la plantilla", not missing, ", ".join(missing))
code_dir = os.path.normpath(os.path.join(os.path.dirname(PATH), fn["CodeUri"]))
mod, export = fn["Handler"].rsplit(".", 1)
check("El manejador existe y se exporta", os.path.exists(os.path.join(code_dir, mod + ".mjs")) and f"export async function {export}(" in handler_src)
log = next(iter(of_type("AWS::Logs::LogGroup").values()))
check("Registros con retención limitada", "RetentionInDays" in log and fn.get("LoggingConfig", {}).get("LogGroup") is not None)

statements = [s for p in fn.get("Policies", []) if isinstance(p, dict) for s in p.get("Statement", [])]
actions = {a for s in statements for a in s["Action"]}
check("IAM: sin acciones comodín", not [a for a in actions if "*" in a])
check("IAM: sin Resource '*'", all(s.get("Resource") != "*" and "*" not in (s.get("Resource") if isinstance(s.get("Resource"), list) else []) for s in statements))
with open(os.path.join(ROOT, "backend", "src", "adapters", "aws.mjs"), encoding="utf-8") as f:
    aws_src = f.read()
SDK_TO_IAM = {
    "PutObjectCommand": ["s3:PutObject"],
    "HeadObjectCommand": ["s3:GetObject", "s3:ListBucket"], "GetObjectCommand": ["s3:GetObject"],
    "CopyObjectCommand": ["s3:GetObject", "s3:PutObject"], "ListObjectVersionsCommand": ["s3:ListBucketVersions"],
    "DeleteObjectsCommand": ["s3:DeleteObject", "s3:DeleteObjectVersion"],
}
used = set(re.findall(r"new (?:lib|sdk)\.(\w+Command)", aws_src))
lacking = sorted({iam for c in used for iam in SDK_TO_IAM.get(c, [f"?{c}"]) if iam not in actions})
check("IAM cubre cada operación del SDK que usa el backend", not lacking, ", ".join(lacking))
check("IAM: la URL prefirmada de subida (PutObject) está permitida en staging/", "s3:PutObject" in actions)
state_st = [st for st in statements if st.get("Sid") == "EstadoDeLaBiblioteca"]
check("IAM: acceso al estado limitado a state/* y a leer/escribir", state_st and sorted(state_st[0]["Action"]) == ["s3:GetObject", "s3:PutObject"] and str(state_st[0]["Resource"].value).endswith("/state/*"))

# ------------------------------------------------------------------ costes
budgets = of_type("AWS::Budgets::Budget")
check("Presupuesto con alertas por correo", budgets and any(n["Subscribers"][0]["SubscriptionType"] == "EMAIL" for b in budgets.values() for n in b["NotificationsWithSubscribers"]))
check("Presupuesto mide el coste BRUTO (sin restar créditos del plan gratuito)",
      all(b["Budget"].get("CostTypes", {}).get("IncludeCredit") is False for b in budgets.values()))
check("Alerta de previsión (FORECASTED) incluida", any(n["Notification"]["NotificationType"] == "FORECASTED" for b in budgets.values() for n in b["NotificationsWithSubscribers"]))
check("Sin recursos de coste fijo (NAT, VPC, WAF, KMS propia, alarmas, EC2, RDS, DynamoDB)",
      not [r["Type"] for r in R.values() if re.match(r"AWS::(EC2|RDS|WAFv2|KMS|ElastiCache|CloudWatch::Alarm|DynamoDB)", r["Type"])])
check("Servicios usados: sólo Cognito, S3, Lambda, CloudFront, Logs, IAM y Budgets",
      {r["Type"].split("::")[1] for r in R.values()} <= {"Cognito", "S3", "Serverless", "Lambda", "CloudFront", "Logs", "Budgets"})

# ------------------------------------------------------------------ sin secretos en la plantilla
with open(PATH, encoding="utf-8") as f:
    raw = f.read()
check("Sin secretos ni claves en la plantilla", not re.search(r"(AKIA[0-9A-Z]{16}|aws_secret_access_key|BEGIN (RSA )?PRIVATE KEY|ClientSecret:)", raw))
check("Sin parámetros NoEcho (no se pasan secretos a la plantilla)", not any(p.get("NoEcho") for p in P.values()))

# ------------------------------------------------------------------ informe
ok = sum(1 for _, p, _ in results if p)
for name, passed, detail in results:
    print(("PASS | " if passed else "FAIL | ") + name + (f"  [{detail}]" if detail and not passed else ""))
print(f"\nValidación de la plantilla SAM: {ok}/{len(results)} comprobaciones superadas")
sys.exit(0 if ok == len(results) else 1)
