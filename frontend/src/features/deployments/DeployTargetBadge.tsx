import type { DeployTarget } from '../../services/deploymentService';

/** Small label showing where a deployment runs. Deployments without a target are VM deployments. */
export default function DeployTargetBadge({ target, className = '' }: { target?: DeployTarget; className?: string }) {
  const managed = target === 'managed';
  return (
    <span
      title={managed ? 'Hosted by CloudOne' : 'Running on your EC2 VM'}
      className={`inline-flex items-center text-[10px] font-medium px-1.5 py-0.5 rounded border whitespace-nowrap ${
        managed ? 'border-sky-800 text-sky-300' : 'border-neutral-700 text-neutral-400'
      } ${className}`}
    >
      {managed ? 'CloudOne' : 'EC2 VM'}
    </span>
  );
}
