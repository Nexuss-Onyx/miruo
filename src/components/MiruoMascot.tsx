import { useId, useState } from 'react';
import miruoDarkImg from '../assets/images/miruo_hybrid_dark_1795454523737.jpg';
import miruoLightImg from '../assets/images/miruo_hybrid_light_1795454523757.jpg';
import miruoListenDarkImg from '../assets/images/miruo_listen_dark_1795455416619.jpg';
import miruoListenLightImg from '../assets/images/miruo_listen_light_1795455416091.jpg';

interface MiruoMascotProps {
  size?: number;
  state?: 'idle' | 'typing' | 'thinking';
  className?: string;
}

/**
 * Precision-sculpted 3D oversized ceramic hood & recessed minimal face bust
 * flowing into the sleek tapered neck & A-line torso.
 */
function SculptedMiruoBust({
  size,
  withBackdrop = true,
  className = '',
}: {
  size: number;
  withBackdrop?: boolean;
  className?: string;
}) {
  const uid = useId().replace(/:/g, '');
  const bgId = `miruo-bg-${uid}`;
  const ceramicId = `miruo-ceramic-${uid}`;
  const faceId = `miruo-face-${uid}`;
  const browShadowId = `miruo-brow-${uid}`;
  const blushId = `miruo-blush-${uid}`;
  const openingClipId = `miruo-clip-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="MIRUO"
      className={`shrink-0 select-none ${className}`}
    >
      <defs>
        <radialGradient id={bgId} cx="50%" cy="35%" r="65%">
          <stop offset="0%" stopColor="#1C1C21" />
          <stop offset="100%" stopColor="#070709" />
        </radialGradient>

        {/* Smooth matte creamy-pearl ceramic 3D lighting */}
        <radialGradient id={ceramicId} cx="42%" cy="22%" r="68%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="46%" stopColor="#F2EFEA" />
          <stop offset="80%" stopColor="#D3CEC6" />
          <stop offset="100%" stopColor="#A6A096" />
        </radialGradient>

        {/* Soft matte warm-ivory recessed inner face */}
        <radialGradient id={faceId} cx="50%" cy="62%" r="58%">
          <stop offset="0%" stopColor="#EFE1D2" />
          <stop offset="70%" stopColor="#DFCCB9" />
          <stop offset="100%" stopColor="#BA9F8B" />
        </radialGradient>

        {/* Subtle warm cheek blush */}
        <radialGradient id={blushId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#D99B84" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#D99B84" stopOpacity="0" />
        </radialGradient>

        {/* Recessed shadow right beneath the straight hood overhang */}
        <linearGradient id={browShadowId} x1="32" y1="27" x2="32" y2="33" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#140D09" stopOpacity="0.48" />
          <stop offset="100%" stopColor="#140D09" stopOpacity="0" />
        </linearGradient>

        {/* Exact hood opening clip so straight brow cleanly overlaps top edge of eyes */}
        <clipPath id={openingClipId}>
          <path d="M18 30.2C18 28.1 19.6 27.4 22.5 27.4H41.5C44.4 27.4 46 28.1 46 30.2C46 35.8 40.4 40.2 32 40.2C23.6 40.2 18 35.8 18 30.2Z" />
        </clipPath>
      </defs>

      {withBackdrop && <circle cx="32" cy="32" r="32" fill={`url(#${bgId})`} />}

      {/* Oversized spherical ceramic hood flowing smoothly into sleek tapered neck & A-line shoulders */}
      <path
        d="M32 7C20.1 7 12.6 15.2 12.6 26.2C12.6 33.4 16.2 38.7 21.1 41.7C22.8 42.8 23.1 44.6 22.2 47.4C20.2 53.2 17.6 59.1 16.2 64H47.8C46.4 59.1 43.8 53.2 41.8 47.4C40.9 44.6 41.2 42.8 42.9 41.7C47.8 38.7 51.4 33.4 51.4 26.2C51.4 15.2 43.9 7 32 7Z"
        fill={`url(#${ceramicId})`}
      />

      {/* Recessed deep hood cavity rim */}
      <path
        d="M17.2 30.2C17.2 27.6 19.2 26.8 22.4 26.8H41.6C44.8 26.8 46.8 27.6 46.8 30.2C46.8 36.4 40.8 40.9 32 40.9C23.2 40.9 17.2 36.4 17.2 30.2Z"
        fill="#241A14"
      />

      {/* Inner face, blush, and eyes clipped cleanly under the straight hood brow */}
      <g clipPath={`url(#${openingClipId})`}>
        <ellipse cx="32" cy="33.5" rx="12.6" ry="9.2" fill={`url(#${faceId})`} />
        <circle cx="24" cy="36.2" r="3.4" fill={`url(#${blushId})`} />
        <circle cx="40" cy="36.2" r="3.4" fill={`url(#${blushId})`} />

        {/* Dark oval eyes positioned slightly high so hood brow overlaps top edge */}
        <rect x="22.8" y="26.1" width="3.7" height="6.8" rx="1.85" fill="#141110" />
        <rect x="37.5" y="26.1" width="3.7" height="6.8" rx="1.85" fill="#141110" />

        {/* Subtle brow overhang shadow */}
        <rect x="17" y="27.2" width="30" height="5.2" fill={`url(#${browShadowId})`} />
      </g>

      {/* Crisp chin ambient shadow under hood lip */}
      <ellipse cx="32" cy="42.4" rx="8.8" ry="1.6" fill="#000000" fillOpacity="0.09" />
    </svg>
  );
}

/**
 * Compact static header & stream attribution medallion.
 */
export function MiruoMark({
  size = 32,
  className = '',
}: MiruoMascotProps) {
  return (
    <span
      style={{ width: size, height: size }}
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full ring-1 ring-zinc-950/22 shadow-[0_2px_8px_-2px_rgba(0,0,0,0.28)] dark:ring-white/20 dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.8)] ${className}`}
    >
      <SculptedMiruoBust size={size} withBackdrop />
    </span>
  );
}

/**
 * Central brand mascot: promotes cleanly from compact resting presence
 * into major focal listening stance (head tilted up, center-focused gaze)
 * when Live Focus is active, with synchronized blinking eyelids.
 */
export function MiruoPresence({
  state = 'idle',
  liveMode = false,
  compactLive = false,
  isListening = false,
  audioLevel = 0,
}: {
  state?: 'idle' | 'typing' | 'thinking';
  liveMode?: boolean;
  compactLive?: boolean;
  isListening?: boolean;
  audioLevel?: number;
}) {
  const [lightFailed, setLightFailed] = useState(false);
  const [darkFailed, setDarkFailed] = useState(false);
  const [listenLightFailed, setListenLightFailed] = useState(false);
  const [listenDarkFailed, setListenDarkFailed] = useState(false);

  const showLightListen = liveMode && !listenLightFailed;
  const showDarkListen = liveMode && !listenDarkFailed;
  const clampedLevel = Math.min(1, Math.max(0, audioLevel));
  const haloScale = liveMode && isListening ? 1 + clampedLevel * 0.32 : 1;
  const haloOpacity = liveMode ? (isListening ? 0.45 + clampedLevel * 0.55 : 0.28) : state === 'thinking' ? 0.9 : 0;

  const sizeClasses = liveMode
    ? compactLive
      ? 'w-[min(48vw,clamp(4.25rem,21dvh,13rem))] mb-0'
      : 'w-[min(58vw,clamp(5rem,25.5dvh,15.5rem))] mb-0.5'
    : 'w-[min(44vw,clamp(7.5rem,24dvh,12rem))] mb-0';

  return (
    <div
      data-mascot-state={liveMode ? 'live' : state}
      data-live-mode={liveMode ? 'true' : 'false'}
      onDragStart={(e) => e.preventDefault()}
      className="pointer-events-none relative flex select-none items-center justify-center [-webkit-touch-callout:none] [-webkit-user-drag:none]"
    >
      {/* Subtle monochrome ground halo during active thinking or voice listening */}
      <div
        aria-hidden="true"
        style={{
          opacity: haloOpacity,
          transform: `scale(${haloScale})`,
        }}
        className="pointer-events-none absolute -bottom-2 h-9 w-40 rounded-full bg-zinc-950/24 blur-xl transition-[opacity,transform] duration-200 dark:bg-white/18"
      />

      {/* Light Chromium Canvas: pure #ffffff background multiplies cleanly into #fafafa without transform isolation */}
      <div
        className={`relative block aspect-[3/4] transition-[width,margin] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] dark:hidden ${sizeClasses}`}
      >
        {lightFailed && (!liveMode || listenLightFailed) ? (
          <div className="flex h-full w-full items-center justify-center">
            <SculptedMiruoBust size={liveMode ? 210 : 144} withBackdrop={false} />
          </div>
        ) : (
          <>
            {/* Resting pose */}
            <div
              aria-hidden={showLightListen}
              className={
                showLightListen
                  ? 'pointer-events-none hidden'
                  : 'relative h-full w-full'
              }
            >
              <img
                src={miruoLightImg}
                alt="MIRUO mascot"
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                referrerPolicy="no-referrer"
                onError={() => setLightFailed(true)}
                className="pointer-events-none h-full w-full select-none object-contain mix-blend-multiply brightness-[1.03] contrast-[1.12] [-webkit-user-drag:none] [mask-image:radial-gradient(ellipse_74%_88%_at_50%_50%,black_62%,transparent_96%)]"
              />
              {/* Resting light-mode blinking eyelids tucked beneath straight brow */}
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                <span
                  style={{
                    left: '37.2%',
                    top: '35.5%',
                    width: '5.7%',
                    height: '5.9%',
                    background: 'linear-gradient(180deg, #b89477 0%, #c9ad97 55%, #e0cab5 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-b-[45%] rounded-t-[2px]"
                >
                  <span className="mb-[18%] h-[1.5px] w-[70%] rounded-full bg-[#3f3126]/65" />
                </span>
                <span
                  style={{
                    left: '57.2%',
                    top: '35.5%',
                    width: '5.7%',
                    height: '6.0%',
                    background: 'linear-gradient(180deg, #b89275 0%, #c09c81 55%, #c7a488 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-b-[45%] rounded-t-[2px]"
                >
                  <span className="mb-[18%] h-[1.5px] w-[70%] rounded-full bg-[#3f3126]/65" />
                </span>
              </div>
            </div>

            {/* Live attentive head-lifted center-looking pose */}
            <div
              aria-hidden={!showLightListen}
              className={
                showLightListen
                  ? 'relative h-full w-full'
                  : 'pointer-events-none hidden'
              }
            >
              <img
                src={miruoListenLightImg}
                alt="MIRUO mascot listening attentively"
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                referrerPolicy="no-referrer"
                onError={() => setListenLightFailed(true)}
                className="pointer-events-none h-full w-full select-none object-contain mix-blend-multiply brightness-[1.03] contrast-[1.12] [-webkit-user-drag:none] [mask-image:radial-gradient(ellipse_74%_88%_at_50%_50%,black_62%,transparent_96%)]"
              />
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                <span
                  style={{
                    left: '37.4%',
                    top: '33.7%',
                    width: '5.5%',
                    height: '6.7%',
                    background: 'linear-gradient(180deg, #dfc9b2 0%, #ecddc6 55%, #e6d4bc 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-[46%]"
                >
                  <span className="mb-[20%] h-[1.5px] w-[70%] rounded-full bg-[#3f3126]/65" />
                </span>
                <span
                  style={{
                    left: '57.1%',
                    top: '33.7%',
                    width: '5.6%',
                    height: '7.0%',
                    background: 'linear-gradient(180deg, #b99980 0%, #c5a78f 55%, #c2a387 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-[46%]"
                >
                  <span className="mb-[20%] h-[1.5px] w-[70%] rounded-full bg-[#3f3126]/65" />
                </span>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Dark Obsidian Canvas: pure #000 perimeter lifts to #060607 with soft floor fade */}
      <div
        className={`relative hidden aspect-[3/4] transition-[width,margin] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] dark:block ${sizeClasses}`}
      >
        {darkFailed && (!liveMode || listenDarkFailed) ? (
          <div className="flex h-full w-full items-center justify-center">
            <SculptedMiruoBust size={liveMode ? 210 : 144} withBackdrop={false} />
          </div>
        ) : (
          <>
            {/* Resting pose */}
            <div
              aria-hidden={showDarkListen}
              className={
                showDarkListen
                  ? 'pointer-events-none hidden'
                  : 'relative h-full w-full'
              }
            >
              <img
                src={miruoDarkImg}
                alt="MIRUO mascot"
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                referrerPolicy="no-referrer"
                onError={() => setDarkFailed(true)}
                className="pointer-events-none h-full w-full select-none object-contain mix-blend-lighten contrast-[1.04] [-webkit-user-drag:none] [mask-image:radial-gradient(ellipse_66%_78%_at_50%_48%,black_44%,transparent_88%)]"
              />
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                <span
                  style={{
                    left: '37.2%',
                    top: '35.3%',
                    width: '5.7%',
                    height: '5.6%',
                    background: 'linear-gradient(180deg, #624634 0%, #9b8365 58%, #cbb397 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-b-[45%] rounded-t-[2px]"
                >
                  <span className="mb-[18%] h-[1.5px] w-[70%] rounded-full bg-[#241b15]/75" />
                </span>
                <span
                  style={{
                    left: '57.1%',
                    top: '35.3%',
                    width: '5.8%',
                    height: '6.0%',
                    background: 'linear-gradient(180deg, #4b3727 0%, #664d37 58%, #775c45 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-b-[45%] rounded-t-[2px]"
                >
                  <span className="mb-[18%] h-[1.5px] w-[70%] rounded-full bg-[#241b15]/75" />
                </span>
              </div>
            </div>

            {/* Live attentive head-lifted center-looking pose */}
            <div
              aria-hidden={!showDarkListen}
              className={
                showDarkListen
                  ? 'relative h-full w-full'
                  : 'pointer-events-none hidden'
              }
            >
              <img
                src={miruoListenDarkImg}
                alt="MIRUO mascot listening attentively"
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                referrerPolicy="no-referrer"
                onError={() => setListenDarkFailed(true)}
                className="pointer-events-none h-full w-full select-none object-contain mix-blend-lighten contrast-[1.04] [-webkit-user-drag:none] [mask-image:radial-gradient(ellipse_66%_78%_at_50%_48%,black_44%,transparent_88%)]"
              />
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                <span
                  style={{
                    left: '37.3%',
                    top: '34.4%',
                    width: '5.6%',
                    height: '6.8%',
                    background: 'linear-gradient(180deg, #987b5e 0%, #b59a7a 58%, #ba9d7f 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-[46%]"
                >
                  <span className="mb-[20%] h-[1.5px] w-[70%] rounded-full bg-[#241b15]/75" />
                </span>
                <span
                  style={{
                    left: '57.1%',
                    top: '33.8%',
                    width: '5.7%',
                    height: '7.2%',
                    background: 'linear-gradient(180deg, #6b533e 0%, #8b6f55 58%, #9b7e62 100%)',
                  }}
                  className="animate-miruo-eyelid-blink absolute flex items-end justify-center rounded-[46%]"
                >
                  <span className="mb-[20%] h-[1.5px] w-[70%] rounded-full bg-[#241b15]/75" />
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
