import api from './api';

export interface GitHubStatus {
  connected: boolean;
  login: string | null;
  avatarUrl: string | null;
}

export interface GitStatus {
  branch: string;
  modified: string[];
  added: string[];
  deleted: string[];
  untracked: string[];
  ahead: number;
  behind: number;
  hasRemote: boolean;
}

export interface GitCommit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface LinkedRepo {
  githubRepo: string;
  defaultBranch: string;
}

export interface GitHubRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  language: string | null;
  description: string | null;
  /** Set when this repo is already imported: open that project instead of importing again. */
  importedProjectId: string | null;
}

export interface FrameworkInfo {
  framework: string;
  label: string;
  usesOwnDockerfile: boolean;
}

export const githubService = {
  async listRepos(): Promise<GitHubRepo[]> {
    const res = await api.get<{ success: boolean; data: { repos: GitHubRepo[] } }>('/github/repos');
    return res.data.data.repos;
  },

  async listBranches(fullName: string): Promise<string[]> {
    const res = await api.get<{ success: boolean; data: { branches: string[] } }>(`/github/repos/${fullName}/branches`);
    return res.data.data.branches;
  },

  async detect(fullName: string, branch: string, root = ''): Promise<FrameworkInfo> {
    const res = await api.get<{ success: boolean; data: FrameworkInfo }>(
      `/github/repos/${fullName}/detect`, { params: { branch, root } }
    );
    return res.data.data;
  },

  async importRepo(data: {
    repo: string; branch: string; name: string; rootDirectory: string;
    envVars: Array<{ key: string; value: string }>;
  }): Promise<{ project: import('../types').Project; framework: string; importedFiles: number; alreadyImported: boolean }> {
    const res = await api.post<{ success: boolean; data: { project: import('../types').Project; framework: string; importedFiles: number; alreadyImported: boolean } }>(
      '/github/import', data
    );
    return res.data.data;
  },

  async getStatus(): Promise<GitHubStatus> {
    const res = await api.get<{ success: boolean; data: GitHubStatus }>('/github/status');
    return res.data.data;
  },

  async disconnect(): Promise<void> {
    await api.delete('/github/disconnect');
  },

  /**
   * Opens GitHub OAuth in the same tab.
   * switchAccount shows GitHub's account picker, for connecting a different account.
   * GitHub returns the user to the page they started from (dashboard or settings).
   */
  startOAuth(opts: { switchAccount?: boolean } = {}): void {
    const params = new URLSearchParams();
    if (window.location.pathname.startsWith('/settings')) params.set('returnTo', '/settings');
    if (opts.switchAccount) params.set('switch', '1');
    const qs = params.toString();
    window.location.href = `/api/github/connect${qs ? `?${qs}` : ''}`;
  },

  async getGitStatus(projectId: string): Promise<{ status: GitStatus; linkedRepo: LinkedRepo | null }> {
    const res = await api.get<{ success: boolean; data: { status: GitStatus; linkedRepo: LinkedRepo | null } }>(
      `/projects/${projectId}/github/status`
    );
    return res.data.data;
  },

  async getLog(projectId: string): Promise<GitCommit[]> {
    const res = await api.get<{ success: boolean; data: { commits: GitCommit[] } }>(
      `/projects/${projectId}/github/log`
    );
    return res.data.data.commits;
  },

  async push(projectId: string, data: {
    message: string;
    repoName?: string;
    isPrivate?: boolean;
  }): Promise<{ commitHash: string; repoUrl: string; branch: string }> {
    const res = await api.post<{ success: boolean; data: { commitHash: string; repoUrl: string; branch: string } }>(
      `/projects/${projectId}/github/push`,
      data
    );
    return res.data.data;
  },
};
