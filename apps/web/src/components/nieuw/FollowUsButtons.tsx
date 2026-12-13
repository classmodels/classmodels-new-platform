/** Bestaande Class-Models-pagina (posts + volgers). Niet /ClassModelsAgency (die geeft een slotje). */
const FACEBOOK_URL = 'https://www.facebook.com/ClassModels.Modeling.Agency/';
const INSTAGRAM_URL = 'https://www.instagram.com/class.models.agency/';

export function FollowUsButtons() {
  return (
    <div className="nieuw-follow-btns">
      <a
        className="nieuw-follow-btn nieuw-follow-btn--facebook"
        href={FACEBOOK_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="currentColor"
            d="M13.5 21v-7.2h2.4l.36-2.8h-2.76V9.2c0-.8.22-1.36 1.38-1.36H16.5V5.34C16.26 5.3 15.42 5.2 14.44 5.2c-2.06 0-3.46 1.26-3.46 3.56v1.24H8.5v2.8h2.48V21h2.52Z"
          />
        </svg>
        Volg ons
      </a>
      <a
        className="nieuw-follow-btn nieuw-follow-btn--instagram"
        href={INSTAGRAM_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="currentColor"
            d="M7.8 2h8.4C19.4 2 22 4.6 22 7.8v8.4c0 3.2-2.6 5.8-5.8 5.8H7.8C4.6 22 2 19.4 2 16.2V7.8C2 4.6 4.6 2 7.8 2Zm0 2C5.7 4 4 5.7 4 7.8v8.4C4 18.3 5.7 20 7.8 20h8.4c2.1 0 3.8-1.7 3.8-3.8V7.8C20 5.7 18.3 4 16.2 4H7.8Zm8.95 1.5a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5ZM12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10Zm0 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"
          />
        </svg>
        Volg ons
      </a>
    </div>
  );
}
