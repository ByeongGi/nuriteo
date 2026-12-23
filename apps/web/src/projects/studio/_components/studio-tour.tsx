"use client";

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode
} from "react";

import { Button } from "#src/components/ui/button.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  CLOSED_STUDIO_TOUR,
  markStudioTourSeen,
  shouldShowStudioTour,
  STUDIO_TOUR_STEPS,
  studioTourCopy,
  studioTourReducer,
  type StudioTourAction,
  type StudioTourState,
  type StudioTourTarget
} from "@/projects/studio/_utils/studio-tour.ts";

interface StudioTourControls {
  readonly dispatch: (action: StudioTourAction) => void;
  readonly state: StudioTourState;
  readonly userId: string;
}

const StudioTourContext = createContext<StudioTourControls | null>(null);

/** Holds the tour for one Studio screen. Without a provider (no signed-in user) there is no tour. */
export function StudioTourProvider({ children, userId }: Readonly<{ children: ReactNode; userId: string }>) {
  const [state, dispatch] = useReducer(studioTourReducer, CLOSED_STUDIO_TOUR);
  const wasOpen = useRef(false);
  // Finishing and skipping both count as seen.
  useEffect(() => {
    if (wasOpen.current && !state.open) markStudioTourSeen(userId);
    wasOpen.current = state.open;
  }, [state.open, userId]);
  const controls = useMemo(() => ({ dispatch, state, userId }), [dispatch, state, userId]);
  return <StudioTourContext value={controls}>{children}</StudioTourContext>;
}

export function useStudioTour(): StudioTourControls | null {
  return useContext(StudioTourContext);
}

interface Highlight {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

/**
 * The tour card, plus a ring around the region each step describes. It starts by itself the first
 * time this user opens a running Studio; `onShowTarget` opens the panel a step points at.
 */
export function StudioTour({ onShowTarget }: Readonly<{ onShowTarget: (target: StudioTourTarget) => void }>) {
  const tour = useStudioTour();
  const t = useMessages();
  const cardRef = useRef<HTMLElement>(null);
  const [highlight, setHighlight] = useState<Highlight>();
  const dispatch = tour?.dispatch;
  const userId = tour?.userId;
  const open = tour?.state.open ?? false;
  const step = STUDIO_TOUR_STEPS[tour?.state.step ?? 0];
  const showTarget = useRef(onShowTarget);
  showTarget.current = onShowTarget;

  useEffect(() => {
    if (userId !== undefined && shouldShowStudioTour(userId)) dispatch?.("start");
  }, [dispatch, userId]);

  useEffect(() => {
    if (open && step !== undefined) showTarget.current(step.target);
  }, [open, step]);

  useLayoutEffect(() => {
    if (!open || step === undefined) return undefined;
    let frame = 0;
    const measure = () => {
      const element = document.querySelector(`[data-studio-tour="${step.target}"]`);
      const rect = element?.getBoundingClientRect();
      setHighlight(
        rect && rect.width > 0 && rect.height > 0
          ? { height: rect.height, left: rect.left, top: rect.top, width: rect.width }
          : undefined
      );
    };
    // The panel a step opens renders on the next frame.
    const remeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    measure();
    remeasure();
    globalThis.addEventListener("resize", remeasure);
    return () => {
      cancelAnimationFrame(frame);
      globalThis.removeEventListener("resize", remeasure);
    };
  }, [open, step]);

  useEffect(() => {
    if (open) cardRef.current?.focus();
  }, [open]);

  if (tour === null || !open || step === undefined) return null;
  const index = tour.state.step;
  const isLast = index === STUDIO_TOUR_STEPS.length - 1;
  const copy = t.studioSession.tour;
  const stepCopy = studioTourCopy(step.target, t);

  return (
    <>
      {highlight ? (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[var(--n-z-popover)] rounded-md outline-2 outline-offset-2 outline-primary transition-[top,left,width,height] duration-200 outline motion-reduce:transition-none"
          style={{ height: highlight.height, left: highlight.left, top: highlight.top, width: highlight.width }}
        />
      ) : null}
      <section
        aria-describedby="studio-tour-description"
        aria-labelledby="studio-tour-title"
        className="fixed right-4 bottom-12 z-[var(--n-z-dialog)] grid w-[min(22rem,calc(100vw-2rem))] gap-3 rounded-lg border border-border bg-surface p-4 text-sm shadow-lg outline-none"
        ref={cardRef}
        role="dialog"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") tour.dispatch("close");
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <p className="m-0 text-xs font-medium text-muted-foreground">
            {formatMessage(copy.progress, { step: index + 1, total: STUDIO_TOUR_STEPS.length })}
          </p>
          <Button size="sm" type="button" variant="ghost" onClick={() => tour.dispatch("close")}>
            {copy.skip}
          </Button>
        </div>
        <h2 className="m-0 text-base font-semibold text-foreground" id="studio-tour-title">
          {stepCopy.title}
        </h2>
        <p className="m-0 leading-relaxed text-muted-foreground" id="studio-tour-description">
          {stepCopy.description}
        </p>
        <div className="flex items-center justify-end gap-2">
          {index > 0 ? (
            <Button size="sm" type="button" onClick={() => tour.dispatch("back")}>
              {copy.back}
            </Button>
          ) : null}
          <Button size="sm" type="button" variant="primary" onClick={() => tour.dispatch(isLast ? "close" : "next")}>
            {isLast ? copy.finish : copy.next}
          </Button>
        </div>
      </section>
    </>
  );
}
