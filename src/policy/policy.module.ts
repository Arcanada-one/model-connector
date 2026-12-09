// CONN-1665 — per-API-key access policy module. PrismaModule is @Global, so
// PolicyService's PrismaService dependency resolves without an explicit import.

import { Module } from '@nestjs/common';
import { PolicyService } from './policy.service';
import { ZeroCostAdmissionService } from './zero-cost-admission.service';

@Module({
  providers: [PolicyService, ZeroCostAdmissionService],
  exports: [PolicyService, ZeroCostAdmissionService],
})
export class PolicyModule {}
