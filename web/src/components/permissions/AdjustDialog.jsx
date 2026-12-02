// The launcher's "adjust for this session": the same editor on the picked profile. What comes back rides on the create call
// (`adjust`) and becomes that session's own permissions; the profile stays as it is.
import { useT } from '../../lib/i18n.js';
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/index.js';
import { ErrorLine } from '../settings/shared.jsx';
import { BLANK, ProfileEditor, specOf, usePermissionData } from './ProfileEditor.jsx';

export default function AdjustDialog({ profile, value, onDone, onClose }) {
  const t = useT();
  const { data, error } = usePermissionData();
  const spec = value || data?.store.profiles[profile] || data?.store.builtin[profile];
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(46rem,calc(100vw-1.5rem))] [&>*]:min-w-0" data-adjust={profile}>
        <DialogHeader>
          <DialogTitle>{t('perm.adjust.title')}: <bdi>{spec?.name || profile}</bdi></DialogTitle>
          <DialogDescription>{t('perm.adjust.hint')}</DialogDescription>
        </DialogHeader>
        <ErrorLine>{error}</ErrorLine>
        {data && spec && (
          <ProfileEditor draft={{ ...BLANK, ...spec }} data={data} name={`adjust-${profile}`} footer={(d) => (
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="outline" onClick={onClose}>{t('perm.cancel')}</Button>
              <Button variant="primary" onClick={() => onDone(specOf(d, data.actions))} data-adjust-done>{t('perm.ses.keepFor')}</Button>
            </div>
          )} />
        )}
      </DialogContent>
    </Dialog>
  );
}
