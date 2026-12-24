import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rejectBot } from "@/lib/botid";

export const dynamic = "force-dynamic";

export async function GET() {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const categories = await prisma.financialCategory.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
  });

  return NextResponse.json({ categories });
}

export async function PATCH(req: NextRequest) {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const { categoryId, costPurpose } = await req.json();

  if (!categoryId || !["cogs", "cac", "overhead"].includes(costPurpose)) {
    return NextResponse.json({ error: "Invalid categoryId or costPurpose" }, { status: 400 });
  }

  const updated = await prisma.financialCategory.update({
    where: { id: categoryId },
    data: { costPurpose },
  });

  return NextResponse.json({ updated });
}
