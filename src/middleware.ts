import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { resolveNextAuthSecret } from "@/lib/nextauth-secret";

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Allow public routes, static files, auth endpoints, icons, and public QR scans
  if (
    pathname.startsWith("/login") ||
    pathname.startsWith("/register") ||
    pathname.startsWith("/activate") ||
    pathname.startsWith("/forgot-password") ||
    pathname.startsWith("/reset-password") ||
    pathname.startsWith("/api/auth") ||
    // Server-to-server integrations authenticate with their own shared-secret header
    // inside the route handler (e.g. /api/integrations/oms/dcs), not a user session.
    pathname.startsWith("/api/integrations/") ||
    pathname.startsWith("/public") ||
    pathname.startsWith("/qr") ||
    pathname.startsWith("/_next") ||
    pathname === "/favicon.ico" ||
    pathname === "/icon.png" ||
    // Anchored to a single root-level path segment (e.g. "/company-logo.png")
    // so it only ever matches the flat static files Next serves straight out
    // of public/ (needed unauthenticated for the login/register pages' logo)
    // - NOT any arbitrarily-nested future route that happens to end in one of
    // these extensions, which would otherwise bypass auth entirely.
    /^\/[^/]+\.(?:svg|png|jpg|jpeg|gif|webp|ico)$/i.test(pathname)
  ) {
    return NextResponse.next();
  }

  // Redirect legacy scanned QR codes formatted as /dcs/<qrToken> to /qr/<qrToken>
  const qrMatch = pathname.match(/^\/dcs\/([A-Za-z0-9_-]{32})$/);
  if (qrMatch) {
    return NextResponse.redirect(new URL(`/qr/${qrMatch[1]}`, req.url));
  }

  const token = await getToken({ req, secret: resolveNextAuthSecret() });

  // Unauthenticated users -> redirect to /login
  if (!token || !token.id) {
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }

  // If mustChangePassword is true, enforce redirect to /change-password on all protected routes
  const mustChangePassword = Boolean(token.mustChangePassword);
  if (mustChangePassword && pathname !== "/change-password") {
    return NextResponse.redirect(new URL("/change-password", req.url));
  }

  const roleKeys = (token.roleKeys as string[]) || [];
  const isAdmin = roleKeys.includes("ADMIN");

  // Server-side Route-Level RBAC Enforcement
  if (pathname.startsWith("/admin") && !isAdmin) {
    return new NextResponse("403 Forbidden: Admin access required", { status: 403 });
  }

  if (pathname.startsWith("/security") && !isAdmin && !roleKeys.includes("SECURITY")) {
    return new NextResponse("403 Forbidden: Security access required", { status: 403 });
  }

  if (pathname.startsWith("/accounts") && !isAdmin && !roleKeys.includes("ACCOUNTS")) {
    return new NextResponse("403 Forbidden: Accounts access required", { status: 403 });
  }

  if (pathname.startsWith("/management") && !isAdmin && !roleKeys.includes("MANAGEMENT")) {
    return new NextResponse("403 Forbidden: Management access required", { status: 403 });
  }

  if (pathname.startsWith("/stores") && !isAdmin && !roleKeys.includes("STORES")) {
    return new NextResponse("403 Forbidden: Stores access required", { status: 403 });
  }

  if (pathname.startsWith("/production") && !isAdmin && !roleKeys.includes("PRODUCTION")) {
    return new NextResponse("403 Forbidden: Production access required", { status: 403 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
