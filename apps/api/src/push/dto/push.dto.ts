import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

class PushKeysDto {
  @IsString()
  p256dh!: string;

  @IsString()
  auth!: string;
}

class SubscriptionInnerDto {
  @IsString()
  endpoint!: string;

  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;
}

export class SubscribePushDto {
  @ValidateNested()
  @Type(() => SubscriptionInnerDto)
  subscription!: SubscriptionInnerDto;
}

export class UnsubscribePushDto {
  @IsString()
  endpoint!: string;
}

export class PatchModelPushSettingsDto {
  @IsOptional()
  notifyHistoryEvents?: boolean;

  @IsOptional()
  notifyAgencyBroadcasts?: boolean;
}

export class BroadcastPushDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body!: string;

  @IsString()
  @IsIn(['all_models', 'all_clients', 'premium', 'non_premium', 'custom_list', 'user_ids'])
  audienceKind!: 'all_models' | 'all_clients' | 'premium' | 'non_premium' | 'custom_list' | 'user_ids';

  @IsOptional()
  @IsUUID()
  listId?: string;

  /** Gerichte push: exact deze gebruikers (Assistent aanvinken). */
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  userIds?: string[];
}

export class CreatePushListDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;
}

export class PatchPushListDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;
}

export class AddListMemberDto {
  @IsUUID()
  userId!: string;
}

export class InboxIdsDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  ids!: string[];
}

export class RegisterPwaDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  deviceId?: string;

  @IsOptional()
  @IsString()
  @IsIn(['standalone', 'browser', 'minimal-ui', 'fullscreen'])
  displayMode?: string;

  @IsOptional()
  @IsString()
  @IsIn(['ios', 'android', 'desktop', 'unknown'])
  platform?: string;

  @IsOptional()
  @IsString()
  @IsIn(['standalone', 'install'])
  source?: string;
}
