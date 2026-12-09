// CONN-1665 — per-API-key access policy module. PrismaModule is @Global, so
// PolicyService's PrismaService dependency resolves without an explicit import.

import { Module } from '@nestjs/common';
import { PolicyService } from './policy.service';
import { ZeroCostAdmissionService } from './zero-cost-admission.service';
import { ZeroCostReservationService } from './zero-cost-reservation.service';
import { FailureDomainRouterService } from './failure-domain-router.service';
import { PreDeltaSseFailoverService } from './pre-delta-sse-failover.service';

@Module({
  providers: [
    PolicyService,
    ZeroCostAdmissionService,
    ZeroCostReservationService,
    FailureDomainRouterService,
    PreDeltaSseFailoverService,
  ],
  exports: [
    PolicyService,
    ZeroCostAdmissionService,
    ZeroCostReservationService,
    FailureDomainRouterService,
    PreDeltaSseFailoverService,
  ],
})
export class PolicyModule {}
