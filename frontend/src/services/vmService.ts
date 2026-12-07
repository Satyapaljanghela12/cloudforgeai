import api from './api';

export interface VMConnection {
  id: string;
  host: string;
  port: number;
  username: string;
  status: 'pending' | 'connected' | 'failed';
  lastChecked: string | null;
}

export type MaintenanceAction = 'clean-build-cache' | 'clean-unused-images' | 'clean-stale-folders' | 'add-swap' | 'restart-nginx';

export interface ContainerStat {
  name: string;
  running: boolean;
  status: string;
  cpuPercent: number | null;
  memUsedMb: number | null;
  projectId: string | null;
  projectName: string | null;
  isProduction: boolean;
}

export interface VmHealth {
  host: string;
  checkedAt: string;
  uptimeSeconds: number;
  os: string;
  cpu: { cores: number; load1: number; load5: number; load15: number };
  memory: { totalMb: number; usedMb: number; availableMb: number };
  swap: { totalMb: number; usedMb: number };
  disk: { totalGb: number; usedGb: number; availableGb: number; usedPercent: number };
  docker: { imagesGb: number; buildCacheGb: number; buildCacheReclaimableGb: number; containersTotal: number; containersRunning: number };
  staleDeployFolders: { count: number; sizeMb: number };
  oomKillsSinceBoot: number;
  containers: ContainerStat[];
  versions: { docker: string; nginx: string };
  warnings: Array<{ level: 'critical' | 'warning'; message: string; action?: MaintenanceAction }>;
}

export const vmService = {
  async getHealth(): Promise<VmHealth> {
    const res = await api.get<{ success: boolean; data: { health: VmHealth } }>('/vm/health');
    return res.data.data.health;
  },

  async runMaintenance(action: MaintenanceAction): Promise<{ message: string; freedMb?: number }> {
    const res = await api.post<{ success: boolean; data: { message: string; freedMb?: number } }>('/vm/maintenance', { action });
    return res.data.data;
  },

  async connect(data: {
    host: string;
    port: number;
    username: string;
    privateKey: string;
  }): Promise<void> {
    await api.post('/vm/connect', data);
  },

  async getStatus(): Promise<VMConnection | null> {
    const res = await api.get<{ success: boolean; data: { vm: VMConnection | null } }>('/vm/status');
    return res.data.data.vm;
  },

  async test(): Promise<{ connected: boolean; vm: VMConnection | null }> {
    const res = await api.post<{ success: boolean; data: { connected: boolean; vm: VMConnection | null } }>('/vm/test', {});
    return res.data.data;
  },

  async disconnect(): Promise<void> {
    await api.delete('/vm/disconnect');
  },
};
