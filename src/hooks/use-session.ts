import { useContext } from "react";
import { SessionContext, type SessionContextValue } from "@/contexts/session";
import type { FundingSource } from "@/lib/api/client";
import type { SessionState } from "@/lib/session";

export type { FundingSource, SessionContextValue, SessionState };

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used within a SessionProvider");
  return value;
}
