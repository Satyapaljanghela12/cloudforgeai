type Ssh = (cmd: string, onLog?: (line: string) => void, timeoutMs?: number) => Promise<string>;

const upstreamDir = '/etc/nginx/cloudforge-backends';

function upstreamFile(projectId: string): string {
  if (!/^[a-f0-9-]{36}$/.test(projectId)) throw new Error('Invalid project ID');
  return upstreamDir + '/' + projectId + '.conf';
}

// Serialize changes across backend processes and concurrent projects on the VM.
export function locked(ssh: Ssh, script: string) {
  const encoded = Buffer.from('set -eu\n' + script).toString('base64');
  return ssh(`printf %s '${encoded}' | base64 -d | sudo flock -w 180 /run/cloudforge-domains.lock bash -se`, undefined, 300_000);
}

export function writeConfig(file: string, content: string) {
  const encoded = Buffer.from(content).toString('base64');
  return `printf %s '${encoded}' | base64 -d > ${file}.new
mv ${file}.new ${file}`;
}

function reload(file: string, content: string, hostname?: string) {
  const conflict = hostname ? ` || printf '%s' "$output" | grep -Fq 'conflicting server name "${hostname}"'` : '';
  return `if [ -f ${file} ]; then cp ${file} ${file}.bak; fi
${writeConfig(file, content)}
if ! output=$(nginx -t 2>&1)${conflict} || ! systemctl reload nginx; then
  if [ -f ${file}.bak ]; then mv ${file}.bak ${file}; else rm -f ${file}; fi
  exit 1
fi
rm -f ${file}.bak`;
}

export function updateDomainBackend(ssh: Ssh, projectId: string, container: string, port: number, initialize = false) {
  const file = upstreamFile(projectId);
  if (!/^cf-[a-z0-9-]+$/.test(container) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VM deployment');
  const content = `# ${container}\nproxy_hide_header X-CloudForge-Deployment;\nadd_header X-CloudForge-Deployment "${container}" always;\nproxy_pass http://127.0.0.1:${port};\n`;
  return locked(ssh, initialize
    ? `mkdir -p ${upstreamDir}
docker port ${container} | grep -Eq ' -> (0.0.0.0|127.0.0.1):${port}$'
if [ ! -f ${file} ]; then ${writeConfig(file, content)}; fi`
    : `mkdir -p ${upstreamDir}
if [ -f ${file} ]; then
${reload(file, content)}
else
${writeConfig(file, content)}
fi`);
}

export function stopDomainBackend(ssh: Ssh, projectId: string, container: string) {
  const file = upstreamFile(projectId);
  if (!/^cf-[a-z0-9-]+$/.test(container)) throw new Error('Invalid VM deployment');
  return locked(ssh, `if [ -f ${file} ] && grep -Fxq '# ${container}' ${file}; then
${reload(file, 'return 503;\n')}
fi`);
}

export async function installDomain(ssh: Ssh, projectId: string, id: string, hostname: string) {
  const backend = upstreamFile(projectId);
  const name = 'cloudforge-domain-' + id;
  const file = '/etc/nginx/conf.d/' + name + '.conf';
  const webroot = '/var/lib/cloudforge-acme';
  const http = `server {
    listen 80;
    server_name ${hostname};
    if ($host != ${hostname}) { return 444; }
    location ^~ /.well-known/acme-challenge/ { root ${webroot}; }
    location / { return 301 https://${hostname}$request_uri; }
}`;
  const tls = `server {
    listen 443 ssl;
    server_name ${hostname};
    if ($host != ${hostname}) { return 444; }
    ssl_certificate /etc/letsencrypt/live/${name}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${name}/privkey.pem;
    client_max_body_size 50m;
    location / {
        include ${backend};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}`;
  await locked(ssh, `if ! command -v certbot >/dev/null; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot; fi
mkdir -p ${webroot}
if [ ! -f ${file} ]; then
${reload(file, http, hostname)}
fi
certbot certonly --webroot -w ${webroot} --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring --cert-name ${name} -d ${hostname} --deploy-hook 'systemctl reload nginx'
systemctl enable --now certbot.timer
${reload(file, http + '\n' + tls, hostname)}`);
}

export function uninstallDomain(ssh: Ssh, id: string) {
  const name = 'cloudforge-domain-' + id;
  const file = '/etc/nginx/conf.d/' + name + '.conf';
  return locked(ssh, `if [ -f ${file} ]; then
  mv ${file} ${file}.bak
  if ! nginx -t || ! systemctl reload nginx; then mv ${file}.bak ${file}; exit 1; fi
  rm -f ${file}.bak
fi
if [ -f /etc/letsencrypt/renewal/${name}.conf ]; then certbot delete --non-interactive --cert-name ${name}; fi`);
}
