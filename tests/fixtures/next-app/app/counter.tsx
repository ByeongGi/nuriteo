"use client";

import { useState } from "react";

const label = "count";

export default function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button id="counter" type="button" onClick={() => setCount((value) => value + 1)}>
      {label}:{count}
    </button>
  );
}
