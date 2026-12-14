import { CreateFolderDialog, DeleteFolderDialog, FolderNameDialog, MakeProjectDialog, NewProjectDialog } from '../Dialogs.jsx';

// `dialog`: {type: 'create' | 'new' | 'rename' | 'delete' | 'new-project' | 'make-project', …} or null.
export default function FolderDialogs({ dialog, defaultCwd, onClose }) {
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
        <FolderNameDialog folder={dialog.folder} onClose={onClose} />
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
