import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PackagesModule } from '../modules/packages/packages.module';
import { VehiclesModule } from '../modules/vehicles/vehicles.module';
import { DestinationsModule } from '../modules/destinations/destinations.module';
import { ExperiencesModule } from '../modules/experiences/experiences.module';
import { BookingModule } from '../modules/booking/booking.module';
import { CustomBookingsModule } from '../modules/custom-bookings/custom-bookings.module';
import { InquiriesModule } from '../modules/inquiries/inquiries.module';
import { ReviewsModule } from '../modules/reviews/reviews.module';
import { UsersModule } from '../modules/users/users.module';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { CheckAvailabilityFlow } from './flows/check-availability.flow';
import { ExploreFlow } from './flows/explore.flow';
import { FindPackagesFlow } from './flows/find-packages.flow';
import { UnknownFlow } from './flows/unknown.flow';
import { MyBookingsFlow } from './flows/my-bookings.flow';
import { MyCustomRequestsFlow } from './flows/my-custom-requests.flow';
import { DriverRequestsFlow } from './flows/driver-requests.flow';
import { SubmitInquiryFlow } from './flows/submit-inquiry.flow';
import { CancelBookingFlow } from './flows/cancel-booking.flow';
import { BookPackageFlow } from './flows/book-package.flow';
import { CustomTripFlow } from './flows/custom-trip.flow';
import { AcceptRejectOfferFlow } from './flows/accept-reject-offer.flow';
import { AddPassengerFlow } from './flows/add-passenger.flow';
import { SubmitReviewFlow } from './flows/submit-review.flow';
import { SubmitOfferFlow } from './flows/submit-offer.flow';
import { IntentRouterService } from './intent/intent-router.service';
import { LLM_PROVIDER } from './interfaces/llm.provider.interface';
import { OllamaProvider } from './providers/ollama.provider';
import { RedisService } from './state/redis.service';

@Module({
  imports: [
    ConfigModule,
    PackagesModule,
    VehiclesModule,
    DestinationsModule,
    ExperiencesModule,
    BookingModule,
    CustomBookingsModule,
    InquiriesModule,
    ReviewsModule,
    UsersModule,
  ],
  controllers: [AiController],
  providers: [
    RedisService,
    { provide: LLM_PROVIDER, useClass: OllamaProvider },
    OllamaProvider,
    IntentRouterService,
    // Phase 1
    FindPackagesFlow,
    ExploreFlow,
    CheckAvailabilityFlow,
    UnknownFlow,
    // Phase 2
    MyBookingsFlow,
    MyCustomRequestsFlow,
    DriverRequestsFlow,
    // Phase 3
    SubmitInquiryFlow,
    CancelBookingFlow,
    BookPackageFlow,
    CustomTripFlow,
    AcceptRejectOfferFlow,
    AddPassengerFlow,
    SubmitReviewFlow,
    SubmitOfferFlow,
    AiService,
  ],
  exports: [AiService],
})
export class AiModule {}
