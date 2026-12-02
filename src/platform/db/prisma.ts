import { PrismaClient, type Prisma } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

function fixtureDatasource(): Pick<Prisma.PrismaClientOptions, 'datasourceUrl'> {
  if (process.env.WABP_STATISTICS_FIXTURE !== 'true' || !process.env.DATABASE_URL) return {};
  const url = new URL(process.env.DATABASE_URL);
  const options = [url.searchParams.get('options'), '-c wabp.statistics_origin=fixture'].filter(Boolean).join(' ');
  url.searchParams.set('options', options);
  return { datasourceUrl: url.toString() };
}

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    ...fixtureDatasource(),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error']
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
