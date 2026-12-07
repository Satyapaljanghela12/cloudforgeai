import { runAgentTask } from '../ai/agentService';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { ApplicationFailure, openRepairWorkspace } from './repairWorkspace';
import { repairLoop, type RepairEvent } from './repairValidation';

export interface RepairRevision {
  sha: string;
  branch: string;
  github: boolean;
}
export type Changes = Array<[string, string]>;

export async function repairApplication(opts: {
  deploymentId: string;
  projectId: string;
  userId: string;
  base: string;
  failure: unknown;
  workspace: Awaited<ReturnType<typeof openRepairWorkspace>>;
  clean: (message: string) => string;
  report: (n: number, phase: string, detail: string) => Promise<void>;
  validate: (report: RepairEvent) => Promise<void>;
  commit: (branch: string, parent: string, changes: Changes) => Promise<RepairRevision>;
  redeploy: (revision: RepairRevision, report: RepairEvent) => Promise<void>;
}) {
  let parent = opts.base;
  const published = new Map<string, string>();
  const ws = opts.workspace;
  await repairLoop(opts.failure, {
    claim: () => deploymentRepository.claimRepair(opts.deploymentId),
    report: opts.report,
    repair: async (n, reason, report) => {
      await report('Analysis', 'Inspecting source and deployment diagnostics at ' + parent.slice(0, 12));
      const before = new Map(ws.changes);
      const summary = await runAgentTask(
        'Identify the concrete root cause and affected files, then fix the application using the file tools. Preserve functionality and tests. Summarize the cause and correction.\nFailure:\n' +
          opts.clean(reason).slice(-4000),
        { projectId: opts.projectId, userId: opts.userId },
        undefined,
        {
          paths: ws.paths,
          execute: async (tool, args) => {
            const result = await ws.execute(tool, args);
            if (tool === 'write_file' && result === 'Updated ' + args.path) await report('File edited', args.path);
            return result;
          },
        },
      );
      await report('Diagnosis', summary || 'The agent returned no diagnosis.');
      const changes = [...ws.changes].filter(([p, c]) => published.get(p) !== c);
      await report('Modified files', changes.map(([p]) => p).join(', ') || 'None');
      if (!changes.some(([p, c]) => before.get(p) !== c))
        throw new ApplicationFailure(
          'Agent produced no new application changes. ' + opts.clean(reason).slice(-1600),
        );
      await opts.validate(report);
      const branch = 'cloudforge/repair-' + opts.deploymentId + '-' + n;
      const revision = await opts.commit(branch, parent, changes);
      for (const [p, c] of changes) published.set(p, c);
      parent = revision.sha;
      await deploymentRepository.setSource(opts.deploymentId, branch, parent, opts.clean(summary));
      await report(revision.github ? 'GitHub commit' : 'CloudForge commit', branch + ' @ ' + parent);
      await report('Redeploying', 'Checking out validated revision ' + parent);
      await opts.redeploy(revision, report);
    },
  });
}
