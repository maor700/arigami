import { useT } from '../../lib/i18n.js';
import Md from '../Md.jsx';

export default function ContentTab({ tab }) {
  const t = useT();
  if (tab.format === 'html') {
    return (
      <iframe
        title={tab.title || t('rail.contentFallback')}
        sandbox="allow-scripts"
        srcDoc={tab.body || ''}
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    );
  }
  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto bg-bg">
      <div className="md-light mx-auto max-w-[860px] px-7 py-6">
        <Md>{tab.body || ''}</Md>
      </div>
    </div>
  );
}
