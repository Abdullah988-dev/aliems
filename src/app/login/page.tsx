import { redirect } from "next/navigation";
import { LoginPageClient } from "@/components/AuthRouteClient";
import { getSessionFromCookies } from "@/lib/auth";
import { getDb, getStorageMode } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const session = await getSessionFromCookies();
  if (session) {
    redirect("/dashboard");
  }

  let storageMode = getStorageMode();

  try {
    const db = await getDb();
    storageMode = db.mode;
  } catch {
    // Keep inferred storageMode fallback if DB check throws here
  }

  return (
    <LoginPageClient
      storageMode={storageMode}
      demoTenants={[]}
      initialMode="login"
    />
  );
}
