"use client";

import { useEffect, useRef } from "react";

/**
 * Returns a ref whose `current` is true while the component is mounted.
 * Async handlers must check it before calling setState so that no state
 * updates (or toasts) happen after unmount.
 */
export default function useMountedRef() {
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  return mounted;
}
