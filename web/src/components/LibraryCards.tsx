import { useState, type ReactNode } from 'react';
import {
  cardLine,
  releaseDate,
  titlePath,
  trailerLine,
  type LibraryItem,
  type ReleaseItem,
} from '../lib/library';
import { backdropUrl, posterUrl } from '../lib/media';
import { Link } from '../router';
import { TitlePoster } from './TitlePoster';

/** The language of the first stream (preferred, fallback or unknown), or that there is no trailer. */
export function LangBadge({ item }: { item: Pick<LibraryItem, 'state' | 'language'> }) {
  return (
    <b className={`lang ${item.state}`}>
      {item.state === 'none' ? 'No trailer' : (item.language ?? 'Trailer')}
    </b>
  );
}

export function PosterCard({ item }: { item: LibraryItem }) {
  return (
    <li>
      <Link to={titlePath(item)} className="pcard">
        <span className="pic">
          <TitlePoster poster={posterUrl(item.imdbId)} title={item.title} />
          <LangBadge item={item} />
        </span>
        <h3>{item.title}</h3>
        <small>{cardLine(item)}</small>
      </Link>
    </li>
  );
}

export function UpcomingCard({ item, today }: { item: ReleaseItem; today: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <article>
      <Link to={titlePath(item)} className="ucard">
        <span className={`thumb cover${broken ? ' empty' : ''}`}>
          {!broken && (
            <img
              src={backdropUrl(item.imdbId)}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setBroken(true)}
            />
          )}
          <span className="date">{releaseDate(item.released!, today)}</span>
          <LangBadge item={item} />
        </span>
        <h3>{item.title}</h3>
        <small>{trailerLine(item) || 'No trailer yet'}</small>
      </Link>
    </article>
  );
}

export function TitleRow({
  item,
  date,
  detail,
  line,
}: {
  item: LibraryItem;
  date: ReactNode;
  detail: ReactNode;
  line: string;
}) {
  return (
    <li>
      <Link to={titlePath(item)} className="trow">
        <span className="when">
          <b>{date}</b>
          <small>{detail}</small>
        </span>
        <span className="pic">
          <TitlePoster poster={posterUrl(item.imdbId)} title={item.title} />
        </span>
        <span className="grow">
          <b>{item.title}</b>
          <small>{line}</small>
        </span>
        <LangBadge item={item} />
      </Link>
    </li>
  );
}
