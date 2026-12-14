import { useT } from '../../lib/i18n.js';
import { CreateFolderDialog, DeleteFolderDialog, FolderNameDialog, MakeProjectDialog, NewProjectDialog, SectionNameDialog, SessionNameDialog } from '../Dialogs.jsx';
import { sectionName } from './RailMenu.jsx';

// `dialog`: {type: 'create' | 'new' | 'rename' | 'delete' | 'new-project' | 'make-project' | 'rename-session' | 'new-section' |
// 'rename-section', …} or null.
export default function RailDialogs({ dialog, defaultCwd, onClose }) {
  const t = useT();
  return (
    <>
      {dialog?.type === 'create' && (
        <CreateFolderDialog
          target={dialog.target}
          dragged={dialog.dragged}
          onClose={onClose}
        />
      )}
      {(dialog?.type === 'new' || dialog?.type === 'rename') && (
        <FolderNameDialog folder={dialog.folder} session={dialog.session} sectionId={dialog.sectionId} onClose={onClose} />
      )}
      {dialog?.type === 'rename-session' && <SessionNameDialog session={dialog.session} onClose={onClose} />}
      {(dialog?.type === 'new-section' || dialog?.type === 'rename-section') && (
        <SectionNameDialog section={dialog.section} currentName={dialog.section && sectionName(dialog.section, t)} items={dialog.items} onClose={onClose} />
      )}
      {dialog?.type === 'delete' && (
        <DeleteFolderDialog
          folder={dialog.folder}
          children={dialog.kids}
          onClose={onClose}
        />
      )}
      {dialog?.type === 'new-project' && (
        <NewProjectDialog defaultCwd={defaultCwd} onClose={onClose} />
      )}
      {dialog?.type === 'make-project' && (
        <MakeProjectDialog
          folder={dialog.folder}
          defaultCwd={dialog.defaultCwd}
          onClose={onClose}
        />
      )}
    </>
  );
}
