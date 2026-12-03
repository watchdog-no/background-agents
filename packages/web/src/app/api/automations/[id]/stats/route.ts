import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { PRIVATE_NO_STORE_HEADERS, relayJsonResponse } from "@/lib/control-plane-json-proxy";

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  try {
    return await relayJsonResponse(
      await controlPlaneUserFetch(`/automations/${encodeURIComponent(id)}/stats`)
    );
  } catch (error) {
    console.error("Failed to fetch automation stats:", error);
    return NextResponse.json(
      { error: "Failed to fetch automation stats" },
      { status: 500, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
}
