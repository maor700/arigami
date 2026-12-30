import { useStoreValue } from '../../lib/store.js';
import { useSideState } from '../../lib/side.js';
import { cardsOf } from './cards.jsx';
import SideCard from './SideCard.jsx';

const NONE = [];

export function CardList({ session, skip = NONE }) {
  const extensions = useStoreValue((s) => s.extensions);
  const browser = useStoreValue((s) => s.browsers[session.id]);
  const { asked } = useSideState();
  return cardsOf(session, { extensions, skip, browser, asked: asked?.session === session.id ? asked.card : null }).map(({ id, title, closed, Body, Tools, props }) => (
    <SideCard key={id} id={id} title={title} closed={closed} extra={Tools && <Tools session={session} {...props} />}>
      <Body session={session} {...props} />
    </SideCard>
  ));
}

/** What a session is about, what it needs and what it runs on. The side shows it on a wide screen, and a sheet on a phone. */
export default function Overview({ session }) {
  return <div data-overview={session.id} className="thin-scroll min-h-0 flex-1 overflow-y-auto"><CardList session={session} /></div>;
}
