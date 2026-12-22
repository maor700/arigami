import { Folder, FolderOpen, FolderTree } from 'lucide-react';
import { useStoreValue } from '../../lib/store.js';
import { AgentAvatar } from '../../openui/primitives.jsx';

/**
 * What tells a project from a folder: a project wears the colour of the session that manages it, or the face of the agent
 * it was born from. A folder is a grey glyph. `controller` is the managing session, or null for a folder.
 */
export default function ProjectMark({ controller, open = false }) {
  const agents = useStoreValue((s) => s.agents);
  if (!controller) {
    const I = open ? FolderOpen : Folder;
    return <span aria-hidden="true" data-folder-mark="" className="flex size-5 shrink-0 items-center justify-center"><I className="size-4 text-muted-foreground" /></span>;
  }
  const color = controller.color || '#c4c4c4';
  const agent = controller.metadata?.agent && (agents || []).find((a) => a.slug === controller.metadata.agent);
  if (agent) return <span data-project-mark="" className="flex shrink-0"><AgentAvatar agent={{ ...agent, color }} size={20} /></span>;
  return (
    <span aria-hidden="true" data-project-mark="" className="flex size-5 shrink-0 items-center justify-center rounded-md" style={{ background: `color-mix(in oklab, ${color} 18%, transparent)`, color }}>
      <FolderTree className="size-3.5" />
    </span>
  );
}
