"use client";

import { useRouter } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { BootPokeball, OPENING_REVEAL_MS } from "@/components/boot-pokeball";
import {
  hasBootSessionReady,
  markBootSessionReady,
  warmBootHotSearchByLanguage,
  warmBootPreviewCards,
  warmBootSetsByLanguage,
  warmClientCardCacheFromApi,
} from "@/lib/client-catalog-cache";
import { listCardImageDisplaySrc } from "@/lib/list-card-image";
import type { CardLanguageFilter, LiveSearchResponse, TcgCard, TcgSet } from "@/types/pokemon";

/** Long enough to see the ball rock, even when everything is already cached. */
const MIN_LOAD_MS = 600;
const MAX_LOAD_MS = 2_400;
/** How long the splash takes to fade out over the app, as in boot-splash.css. */
const FADE_MS = 360;

type BootPhase = "loading" | "opening" | "done";

type BootstrapPayload = {
  setsByLanguage?: Partial<Record<CardLanguageFilter, TcgSet[]>>;
  previewCards?: TcgCard[];
  hotSearchByLanguage?: Partial<Record<CardLanguageFilter, LiveSearchResponse>>;
  cardSlugs?: string[];
  stats?: {
    setCount?: number;
    previewCount?: number;
    hotCardCount?: number;
    loadMs?: number;
  };
};

async function loadBootstrap(signal: AbortSignal) {
  const response = await fetch("/api/bootstrap", { signal });

  if (!response.ok) {
    throw new Error("Bootstrap request failed");
  }

  return (await response.json()) as BootstrapPayload;
}

function preloadImages(urls: string[]) {
  return Promise.allSettled(
    urls.map(
      (url) =>
        new Promise<void>((resolve) => {
          const image = new window.Image();
          image.decoding = "async";
          image.onload = () => resolve();
          image.onerror = () => resolve();
          image.src = url;
        }),
    ),
  );
}

function subscribeBootSession(onStoreChange: () => void) {
  window.addEventListener("storage", onStoreChange);
  window.addEventListener("pokedex-boot-complete", onStoreChange);

  return () => {
    window.removeEventListener("storage", onStoreChange);
    window.removeEventListener("pokedex-boot-complete", onStoreChange);
  };
}

function isBlockingSplashRoute(pathname: string) {
  return pathname === "/" || pathname === "";
}

export function AppBootSplash() {
  const router = useRouter();
  const bootSkipped = useSyncExternalStore(
    subscribeBootSession,
    hasBootSessionReady,
    () => false,
  );
  const [phase, setPhase] = useState<BootPhase>("loading");
  const [statusText, setStatusText] = useState("Summoning your card dex...");
  const [progress, setProgress] = useState(8);
  const progressRef = useRef(8);

  const bumpProgress = (next: number) => {
    progressRef.current = Math.max(progressRef.current, Math.min(100, next));
    setProgress(progressRef.current);
  };

  useEffect(() => {
    if (bootSkipped) {
      document.documentElement.classList.add("app-ready");
      return;
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    let cancelled = false;
    let opened = false;
    const blockOnSplash = isBlockingSplashRoute(window.location.pathname);

    const creepTimer = window.setInterval(() => {
      if (progressRef.current < 72) {
        bumpProgress(progressRef.current + 2);
      }
    }, 140);

    const beginOpen = () => {
      if (opened || cancelled) {
        return;
      }

      opened = true;
      window.clearInterval(creepTimer);
      bumpProgress(100);
      setStatusText("Gotcha!");
      setPhase("opening");

      const finish = () => {
        markBootSessionReady();
        document.documentElement.classList.add("app-ready");
        window.dispatchEvent(new Event("pokedex-boot-complete"));
        setPhase("done");
      };
      if (!blockOnSplash) {
        window.setTimeout(finish, 0);
        return;
      }
      // The app fades in behind the open ball. The splash leaves once it is out of sight.
      const isStill = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.setTimeout(
        () => {
          document.documentElement.classList.add("app-ready");
          window.setTimeout(finish, FADE_MS);
        },
        isStill ? 0 : OPENING_REVEAL_MS,
      );
    };

    const scheduleOpen = () => {
      if (!blockOnSplash) {
        beginOpen();
        return;
      }

      const elapsed = Date.now() - startedAt;
      const remaining = Math.max(0, MIN_LOAD_MS - elapsed);
      window.setTimeout(beginOpen, remaining);
    };

    const continueBackgroundWarmup = async (payload: BootstrapPayload) => {
      const imageUrls = [
        ...(payload.previewCards ?? []).map((card) => card.image),
        ...Object.values(payload.hotSearchByLanguage ?? {})
          .flatMap((response) => response?.results ?? [])
          .map((result) => result.card.image),
      ]
        .filter((url) => Boolean(url) && url !== "/icon.svg")
        .map((url) => listCardImageDisplaySrc(url))
        .slice(0, 8);

      const slugs = payload.cardSlugs ?? payload.previewCards?.map((card) => card.slug) ?? [];
      const saveData =
        typeof navigator !== "undefined" &&
        "connection" in navigator &&
        (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
      const warmSlugs = saveData ? slugs.slice(0, 2) : slugs.slice(0, 4);

      await Promise.allSettled(
        warmSlugs.map(async (slug) => {
          if (!saveData) {
            await warmClientCardCacheFromApi(slug, controller.signal);
          }
        }),
      );

      for (const href of ["/search", "/portfolio", "/settings"]) {
        router.prefetch(href);
      }

      await Promise.race([
        preloadImages(imageUrls),
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, 900);
        }),
      ]);
    };

    let warmupIdleId: number | undefined;
    let warmupTimeoutId: number | undefined;

    const loadTask = (async () => {
      try {
        setStatusText("Syncing sets and market picks...");
        bumpProgress(24);

        const payload = await loadBootstrap(controller.signal);
        bumpProgress(76);

        if (payload.setsByLanguage) {
          warmBootSetsByLanguage(payload.setsByLanguage);
        }

        if (payload.previewCards?.length) {
          warmBootPreviewCards(payload.previewCards);
        }

        if (payload.hotSearchByLanguage) {
          warmBootHotSearchByLanguage(payload.hotSearchByLanguage);
        }

        const setCount = payload.stats?.setCount ?? payload.setsByLanguage?.all?.length ?? 0;
        const hotCount = payload.stats?.hotCardCount ?? 0;
        setStatusText(
          setCount > 0
            ? `Ready — ${setCount.toLocaleString()} sets, ${hotCount.toLocaleString()} hot cards`
            : "Trainer gear loaded",
        );
        bumpProgress(100);
        scheduleOpen();
        const startWarmup = () => {
          if (cancelled || controller.signal.aborted) {
            return;
          }
          void continueBackgroundWarmup(payload);
        };
        if (typeof window.requestIdleCallback === "function") {
          warmupIdleId = window.requestIdleCallback(startWarmup, { timeout: 2500 });
        } else {
          warmupTimeoutId = window.setTimeout(startWarmup, 700);
        }
      } catch {
        setStatusText("Starting with offline catalog...");
        bumpProgress(100);
        scheduleOpen();
      }
    })();

    if (!blockOnSplash) {
      scheduleOpen();
    }

    const deadlineTimer = window.setTimeout(() => {
      scheduleOpen();
    }, MAX_LOAD_MS);

    void loadTask.finally(() => {
      window.clearTimeout(deadlineTimer);
    });

    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(creepTimer);
      window.clearTimeout(deadlineTimer);
      if (warmupIdleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(warmupIdleId);
      }
      if (warmupTimeoutId !== undefined) {
        window.clearTimeout(warmupTimeoutId);
      }
    };
  }, [bootSkipped, router]);

  if (bootSkipped || phase === "done") {
    return null;
  }

  return (
    <div
      className={`app-boot-splash app-boot-splash--${phase}`}
      role="status"
      aria-live="polite"
      aria-busy={phase === "loading"}
    >
      <div className="app-boot-splash__backdrop" />
      <div className="app-boot-splash__panel">
        <BootPokeball opening={phase === "opening"} />

        <p className="app-boot-splash__brand pokemon-display-title">PokePokedex</p>
        <p className="app-boot-splash__status">{statusText}</p>

        <div
          className="app-boot-splash__progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <span
            className="app-boot-splash__progress-bar"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    </div>
  );
}
