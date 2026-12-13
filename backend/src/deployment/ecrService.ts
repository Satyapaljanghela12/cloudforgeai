import {
  BatchGetImageCommand,
  ECRClient,
  GetAuthorizationTokenCommand,
  ImageAlreadyExistsException,
  PutImageCommand,
} from '@aws-sdk/client-ecr';
import type Dockerode from 'dockerode';
import { config } from '../config/env';

/**
 * ECR access for CloudOne managed hosting.
 * Credentials come from the default AWS chain (EC2 instance role). No keys in code.
 * Callers pass the shared deployment Docker client (getDeploymentDocker()).
 */

export interface EcrAuth {
  username: 'AWS';
  password: string;
  serveraddress: string;
}

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

function registryHost(): string {
  const host = config.ecrRepository.split('/')[0];
  if (!host || !config.ecrRepository.includes('/')) throw new Error('ECR_REPOSITORY is not configured.');
  return host;
}

export async function getEcrAuth(): Promise<EcrAuth> {
  const host = registryHost();
  const client = new ECRClient({ region: config.awsRegion });
  try {
    const out = await client.send(new GetAuthorizationTokenCommand({}));
    const token = out.authorizationData?.[0]?.authorizationToken;
    if (!token) throw new Error('ECR returned no authorization token.');
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep < 0 || decoded.slice(0, sep) !== 'AWS') throw new Error('Unexpected ECR token format.');
    return { username: 'AWS', password: decoded.slice(sep + 1), serveraddress: 'https://' + host };
  } finally {
    client.destroy();
  }
}

/** Tag portion of an image reference ("repo:tag" -> "tag"; bare value is treated as the tag). */
function tagOf(ref: string): string {
  const lastSlash = ref.lastIndexOf('/');
  const colon = ref.indexOf(':', lastSlash + 1);
  return colon >= 0 ? ref.slice(colon + 1) : ref;
}

/**
 * Push a local image to ECR as `${ECR_REPOSITORY}:<tag>` and return the remote reference.
 * `localTag` is either a full local reference ("name:tag") or a bare tag already
 * applied under ECR_REPOSITORY.
 */
export async function pushImage(
  docker: Dockerode,
  localTag: string,
  onLog: (line: string) => void,
): Promise<string> {
  registryHost();
  const tag = tagOf(localTag);
  if (!TAG_RE.test(tag)) throw new Error('Invalid image tag.');
  const remote = `${config.ecrRepository}:${tag}`;

  if (localTag !== remote) {
    const source = localTag.includes(':') ? localTag : remote;
    if (source !== remote) await docker.getImage(source).tag({ repo: config.ecrRepository, tag });
  }

  const auth = await getEcrAuth();
  const stream = await docker.getImage(remote).push({ tag, authconfig: auth });
  let lastStatus = '';
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err: Error | null) => (err ? reject(new Error('Image push failed: ' + err.message)) : resolve()),
      (e: { status?: string; id?: string; error?: string; errorDetail?: { message?: string } }) => {
        if (e.error || e.errorDetail) {
          reject(new Error('Image push failed: ' + (e.errorDetail?.message ?? e.error ?? 'unknown error')));
          return;
        }
        // Forward only short status lines; skip per-layer progress noise. Never includes auth data.
        const status = e.status ? (e.id ? `${e.id}: ${e.status}` : e.status).slice(0, 200) : '';
        if (status && !/^(Pushing|Waiting|Preparing)\b/.test(e.status ?? '') && status !== lastStatus) {
          lastStatus = status;
          onLog(status);
        }
      },
    );
  });
  return remote;
}

/** Best-effort local image removal; errors are ignored. */
export async function removeLocalImage(docker: Dockerode, ref: string): Promise<void> {
  try {
    await docker.getImage(ref).remove({ force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Add `newTag` to the image currently tagged `sourceTag` in ECR_REPOSITORY by copying its
 * manifest (registry-side, no pull or rebuild). Returns the new remote reference.
 */
export async function retagImage(sourceTag: string, newTag: string): Promise<string> {
  registryHost();
  if (!TAG_RE.test(sourceTag) || !TAG_RE.test(newTag)) throw new Error('Invalid image tag.');
  const repositoryName = config.ecrRepository.slice(config.ecrRepository.indexOf('/') + 1);
  const client = new ECRClient({ region: config.awsRegion });
  try {
    const got = await client.send(new BatchGetImageCommand({
      repositoryName,
      imageIds: [{ imageTag: sourceTag }],
      acceptedMediaTypes: [
        'application/vnd.docker.distribution.manifest.v2+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.oci.image.index.v1+json',
      ],
    }));
    const image = got.images?.[0];
    if (!image?.imageManifest) throw new Error(`Image ${sourceTag} is no longer in the registry.`);
    try {
      await client.send(new PutImageCommand({
        repositoryName,
        imageManifest: image.imageManifest,
        imageManifestMediaType: image.imageManifestMediaType,
        imageTag: newTag,
      }));
    } catch (err) {
      if (!(err instanceof ImageAlreadyExistsException)) throw err;
    }
    return `${config.ecrRepository}:${newTag}`;
  } finally {
    client.destroy();
  }
}
