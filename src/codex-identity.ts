import { z } from 'zod';

export const codexModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)
  .refine(value => !/^(?:sk-|[a-f0-9]{64}$)|:\/\//i.test(value));
export const codexEffort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
