import api from './api';

export type DeploymentStatus = 'pending' | 'building' | 'running' | 'failed' | 'stopped';

export interface Deployment {
  id: string;
  projectId: string;
  version: number;
  status: DeploymentStatus;
  url: string | null;
  port: number | null;
  error: string | null;
  branch: string | null;
  commitSha: string | null;
  commitMessage: string | null;
  /** 'managed' = CloudOne hosting, 'vm' = the user's EC2 VM. Missing on very old API responses. */
  target?: DeployTarget;
  slug?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DeployTarget = 'vm' | 'managed';

export interface ManagedStatus {
  configured: boolean;
  domain: string | null;
}

/** Where a project came from, plus its production and latest deployment. */
export interface ProjectSource {
  source: 'ide' | 'github';
  repo: string | null;
  branch: string | null;
  rootDirectory: string;
  framework: string | null;
  production: Deployment | null;
  latest: Deployment | null;
}

/** GitHub push-to-deploy state for an imported project. */
export interface AutoDeployStatus {
  available: boolean;
  /** Why it's unavailable (null when available). */
  reason: string | null;
  enabled: boolean;
  target: DeployTarget | null;
  branch: string | null;
}

export interface EnvVarSummary {
  key: string;
  updatedAt: string;
}

export interface DeploymentLog {
  message: string;
  createdAt: string;
}

export const deploymentService = {
  async deploy(projectId: string, target?: DeployTarget): Promise<Deployment> {
    const res = await api.post<{ success: boolean; data: { deployment: Deployment } }>(
      `/projects/${projectId}/deploy`, target ? { target } : {}
    );
    return res.data.data.deployment;
  },

  /** Whether CloudOne hosting is available and which domain apps are served under. */
  async getManagedStatus(): Promise<ManagedStatus> {
    const res = await api.get<{ success: boolean; data: ManagedStatus }>('/deployments/managed/status');
    return res.data.data;
  },

  async list(projectId: string): Promise<Deployment[]> {
    const res = await api.get<{ success: boolean; data: { deployments: Deployment[] } }>(
      `/projects/${projectId}/deployments`
    );
    return res.data.data.deployments;
  },

  async get(deploymentId: string): Promise<Deployment> {
    const res = await api.get<{ success: boolean; data: { deployment: Deployment } }>(
      `/deployments/${deploymentId}`
    );
    return res.data.data.deployment;
  },

  async getLogs(deploymentId: string): Promise<{ logs: DeploymentLog[]; status: DeploymentStatus; url: string | null }> {
    const res = await api.get<{ success: boolean; data: { logs: DeploymentLog[]; status: DeploymentStatus; url: string | null } }>(
      `/deployments/${deploymentId}/logs`
    );
    return res.data.data;
  },

  async stop(deploymentId: string): Promise<void> {
    await api.post(`/deployments/${deploymentId}/stop`, {});
  },

  /** Promote an earlier deployment's image back to production (no rebuild). Returns the new deployment. */
  async rollback(deploymentId: string): Promise<Deployment> {
    const res = await api.post<{ success: boolean; data: { deployment: Deployment } }>(
      `/deployments/${deploymentId}/rollback`, {}
    );
    return res.data.data.deployment;
  },

  /** The running app's own output (stdout/stderr). */
  async getRuntimeLogs(deploymentId: string, tail = 300): Promise<{ running: boolean; logs: string }> {
    const res = await api.get<{ success: boolean; data: { running: boolean; logs: string } }>(
      `/deployments/${deploymentId}/runtime-logs`, { params: { tail } }
    );
    return res.data.data;
  },

  async getSource(projectId: string): Promise<ProjectSource> {
    const res = await api.get<{ success: boolean; data: ProjectSource }>(`/projects/${projectId}/source`);
    return res.data.data;
  },

  async getAutoDeploy(projectId: string): Promise<AutoDeployStatus> {
    const res = await api.get<{ success: boolean; data: AutoDeployStatus }>(`/projects/${projectId}/auto-deploy`);
    return res.data.data;
  },

  async setAutoDeploy(projectId: string, enabled: boolean, target?: DeployTarget): Promise<AutoDeployStatus> {
    const res = await api.post<{ success: boolean; data: AutoDeployStatus }>(
      `/projects/${projectId}/auto-deploy`, target ? { enabled, target } : { enabled }
    );
    return res.data.data;
  },

  async listEnv(projectId: string): Promise<EnvVarSummary[]> {
    const res = await api.get<{ success: boolean; data: { envVars: EnvVarSummary[] } }>(`/projects/${projectId}/env`);
    return res.data.data.envVars;
  },

  async setEnv(projectId: string, key: string, value: string): Promise<void> {
    await api.put(`/projects/${projectId}/env`, { key, value });
  },

  async deleteEnv(projectId: string, key: string): Promise<void> {
    await api.delete(`/projects/${projectId}/env/${encodeURIComponent(key)}`);
  },

  /**
   * Stream deployment logs via SSE while building.
   * Calls onLog for each log line, calls onDone when complete.
   */
  streamLogs(
    deploymentId: string,
    onLog: (message: string) => void,
    onDone: (status: DeploymentStatus, url: string | null) => void
  ): () => void {
    const es = new EventSource(`/api/deployments/${deploymentId}/logs`);

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          message?: string;
          done?: boolean;
          status?: DeploymentStatus;
          url?: string | null;
        };
        if (data.message) onLog(data.message);
        if (data.done) {
          onDone(data.status ?? 'failed', data.url ?? null);
          es.close();
        }
      } catch { /* ignore */ }
    };

    // EventSource reconnects with Last-Event-ID. Only a server terminal event
    // determines the deployment outcome.

    return () => es.close();
  },
};
