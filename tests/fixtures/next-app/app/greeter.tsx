"use client";

import { useState } from "react";
import { greet } from "./actions";

export function Greeter() {
  const [reply, setReply] = useState("");
  return (
    <p>
      <button id="greet" type="button" onClick={async () => setReply(await greet("kernel"))}>
        greet
      </button>
      <output id="reply">{reply}</output>
    </p>
  );
}
