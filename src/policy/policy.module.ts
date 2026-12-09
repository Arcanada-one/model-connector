// CONN-1665 — per-API-key access policy module. PrismaModule is @Global, so
// PolicyService's PrismaService dependency resolves without an explicit import.

import { Module } from '@nestjs/common';
import { PolicyService } from './policy.service';
import { ZeroCostAdmissionService } from './zero-cost-admission.service';
import { ZeroCostReservationService } from './zero-cost-reservation.service';

@Module({
  providers: [PolicyService, ZeroCostAdmissionService, ZeroCostReservationService],
  exports: [PolicyService, ZeroCostAdmissionService, ZeroCostReservationService],
})
export class PolicyModule {}
