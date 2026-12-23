import { useState } from 'react';
import { titleInitials } from '../lib/gaps';

/** A poster, or the title's initials while there is none or it does not load. */
export function TitlePoster({ poster, title }: { poster?: string | null; title?: string | null }) {
  const [broken, setBroken] = useState(false);
  if (poster && !broken)
    return (
      <img src={poster} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
    );
  return (
    <span className="ph" aria-hidden="true">
      {titleInitials(title)}
    </span>
  );
}
