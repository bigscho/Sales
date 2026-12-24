import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rejectBot } from "@/lib/botid";

export const dynamic = "force-dynamic";

export async function GET() {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const members = await prisma.teamMember.findMany({
    orderBy: [{ role: "asc" }, { name: "asc" }],
  });
  return NextResponse.json({ members });
}

export async function POST(request: NextRequest) {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const body = await request.json();
  const { name, role, tier } = body;

  const member = await prisma.teamMember.create({
    data: { name, role, tier: tier || 1 },
  });

  return NextResponse.json({ member });
}

export async function PATCH(request: NextRequest) {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const body = await request.json();
  const { id, ...updateData } = body;

  const member = await prisma.teamMember.update({
    where: { id },
    data: updateData,
  });

  return NextResponse.json({ member });
}
