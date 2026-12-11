export const BOOKING_AGENT_REDIS_CLIENT = Symbol("BOOKING_AGENT_REDIS_CLIENT");

export type BookingAgentRedisClient = import("ioredis").default;
