import { Injectable } from "@nestjs/common";
import { ClientIpThrottlerGuard } from "../../common/throttling/client-ip-throttler.guard";

@Injectable()
export class BookingReceiptThrottlerGuard extends ClientIpThrottlerGuard {}
