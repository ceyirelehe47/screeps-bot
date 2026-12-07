import type { RoomType } from "@/types/system";
import type { DepositHarvestConfig } from "@/runtime/depositHarvest";
import type { CompactMarketConfig } from "@/runtime/market/policy";

declare global {
  interface ScreepsMemoryConfig {
    /** 新市场首发仅开启 dryRun；live 执行器尚未接入。 */
    market?: CompactMarketConfig;
    depositHarvest?: Partial<DepositHarvestConfig>;
    /** 按目标房绑定一次手动清剿，完成后由母房直接或经指定中转房维持普通驻军。 */
    warGarrisons?: Record<string, {
      sourceRoom: string;
      viaRoom?: string;
      enemyUsername: string;
      warSourceRoom: string;
      warCreatedAt: number;
      reinforceFromHome?: boolean;
    }>;
    /** 清剿全部完成后，由共用Observer周期复查指定对手的重建。 */
    warRebuildWatch?: Record<string, {
      sourceRoom: string;
      targetRooms: string[];
      enemyUsername: string;
      intervalTicks: number;
      /** 多个目标共用一对战斗成员；控制器攻击独立执行。 */
      sharedSquad?: boolean;
    }>;
    rooms?: Record<
      string,
      {
        type?: RoomType;
        /** 孵化出口；按 spawn 名配置。空数组恢复引擎默认，坏值保留兼容安全策略。 */
        spawnExitDirections?: Record<string, DirectionConstant[]>;
      }
    >;
    worker?: {
      maxPerRoom?: number;
      dynamicBeforeRcl4?: boolean;
      dynamicMaxBonus?: number;
      useWorkPosAllocation?: boolean;
    };
    energyPickup?: {
      preferredMin?: number;
      /** Room names where carriers may withdraw ENERGY from terminal as a generic pickup source. */
      terminalPickupRooms?: Record<string, boolean>;
      /** Explicit, temporary room grants for Spawn/Extension Terminal bootstrap recovery. */
      terminalBootstrapRecoveryRooms?: Record<string, boolean>;
    };
    pixelGenerator?: {
      enabled?: boolean;
    };
    roomPlannerBuild?: {
      enabled?: boolean;
      maxNewSitesPerRoom?: number;
    };
    productionMonitor?: {
      enabled?: boolean;
    };
    crossShard?: {
      enabled?: boolean;
    };
    telemetry?: {
      enabled?: boolean;
      sampleInterval?: number;
      segmentId?: number;
      /** 默认 8000；定向诊断可显式设为 0。 */
      minBucket?: number;
    };
    movementMetrics?: {
      /** 显式观测模式：off（不记录）/ totals（默认，仅累计 totals）/ rooms（含房间分桶，定向诊断用）。 */
      mode?: "off" | "totals" | "rooms";
      /** @deprecated 旧开关，等价于 mode:"totals"；显式 mode 优先。 */
      roomStats?: boolean;
    };
    marketSaleDiagnostics?: {
      /** 市场子 phase 临时诊断窗口（提交 A 测量用）：窗口到期自动关闭。 */
      enabled?: boolean;
      windowTicks?: number;
    };
    /** 持久化优化默认关闭；已有冷 manifest 即使停用，也必须先恢复完整链。 */
    memoryStorage?: {
      permitChain?: {
        enabled?: boolean;
        banks?: [number[], number[]];
        minBucket?: number;
        minFreeCpu?: number;
      };
    };
    cpuProfiler?: {
      enabled?: boolean;
      sampleInterval?: number;
      historyLimit?: number;
      emaAlpha?: number;
      roomRoleAggregation?: boolean;
      heapStats?: boolean;
      fixedActionCpuCost?: number;
    };
    synthesisControl?: {
      enabled?: boolean;
      sampleInterval?: number;
      defaultBatchSize?: number;
      rooms?: Record<
        string,
        {
          enabled?: boolean;
          batchSize?: number;
          donorRoomNames?: string[];
          reagentLabIds?: string[];
          reactions?: Array<
            {
              product?: ResourceConstant;
              targetAmount?: number;
              batchSize?: number;
              donorRoomNames?: string[];
            }
          >;
        }
      >;
    };
    homeDefense?: {
      boostTarget?: number;
      maxDefenders?: number;
      maxBoostBuyPrice?: number;
      maxBoostDealEnergyCostRatio?: number;
      rooms?: Record<string, { boostLabId?: string }>;
    };
    resourceControl?: {
      enabled?: boolean;
      sampleInterval?: number;
      taskMaxPerRun?: number;
      capacityBalancing?: {
        enabled?: boolean;
        terminalHeadroomRecoveryEnabled?: boolean;
        storagePressureFreeCapacity?: number;
        storageReliefTargetFreeCapacity?: number;
        receiverStorageMinFreeCapacity?: number;
        terminalPressureFreeCapacity?: number;
        terminalReliefTargetFreeCapacity?: number;
        receiverTerminalMinFreeCapacity?: number;
        maxPlannedAmountPerTask?: number;
        maxNewTasksPerRun?: number;
        automaticTaskNoProgressTtl?: number;
        sourceDepletedGraceTicks?: number;
        t3ReservePerRoom?: number;
      };
      rooms?: Record<
        string,
        {
          energyFloor?: number;
          energyTarget?: number;
          energyExportStart?: number;
          terminalEnergyReserve?: number;
          transferBatchSize?: number;
          mineralFloor?: Partial<Record<ResourceConstant, number>>;
          mineralExportStart?: Partial<Record<ResourceConstant, number>>;
        }
      >;
      market?: {
        enabled?: boolean;
        emergencyBuyEnabled?: boolean;
        creditReserve?: number;
        energyShadowPrice?: number;
        nativeMineralAutoSellThreshold?: number;
        maxDealsPerRun?: number;
        minDealAmount?: number;
        maxDealAmount?: number;
        maxDealEnergyCostRatio?: number;
        minSellPrice?: Partial<Record<ResourceConstant, number>>;
        maxBuyPrice?: Partial<Record<ResourceConstant, number>>;
        sellResources?: ResourceConstant[];
        buyResources?: ResourceConstant[];
      };
      synthesis?: {
        enabled?: boolean;
        maxGeneratedPerRun?: number;
        rooms?: Record<
          string,
          {
            demands?: Partial<Record<ResourceConstant, number>>;
            donorRoomNames?: string[];
          }
        >;
      };
    };
    marketSaleAutomation?: {
      mode?: "off" | "shadow" | "maker" | "direct" | "hybrid" | "emergencyStop";
      directCapability?:
        | "legacy-canary"
        | "continuous-v2"
        | "continuous-v3";
      shadowStrategy?: "maker" | "direct";
      configRevision?: string;
      sellResources?: ResourceConstant[];
      hardFloor?: Partial<Record<ResourceConstant, number>>;
      economicFloor?: Partial<Record<ResourceConstant, number>>;
      forecastBuffer?: Partial<Record<ResourceConstant, number>>;
      minDealAmount?: number;
      maxDealAmount?: number;
      makerBatchAmount?: number;
      maxManagedOrders?: number;
      minFreeOrderSlots?: number;
      creditReserve?: number;
      rollingFeeBudget?: number;
      feeWindowTicks?: number;
      terminalEnergyReserve?: number;
      energyShadowPrice?: number;
      directDiscountRatio?: number;
      minHistoryDays?: number;
      minHistoryTransactions?: number;
      minHistoryVolume?: number;
      historyFloorRatio?: number;
      historyMaxAgeDays?: number;
      minReferenceOrderAmount?: number;
      minReferenceOrderNotional?: number;
      minReferenceOrderCount?: number;
      minReferenceDistinctRooms?: number;
      referenceDepthMultiplier?: number;
      maxHistoryAskDeviationRatio?: number;
      makerAskFloorRatio?: number;
      makerHistoryVolumeRatio?: number;
      orderPolicyTtl?: number;
      mutationBackoffTicks?: number;
      maxDirectDealAmount?: number;
      maxDirectDealsPerCycle?: number;
      minDirectOrderAmount?: number;
      minDirectOrderNotional?: number;
      maxDirectRawOrdersScannedPerCycle?: number;
      maxDirectEligibleOrdersPricedPerCycle?: number;
      maxDirectTransactionEnergy?: number;
      directCanaryMaxConfirmedDeals?: number;
      energyShadowHardFloor?: number;
      planningSnapshotMaxAgeTicks?: number;
      canary?: {
        enabled?: boolean;
        allowExpansion?: boolean;
      };
      orderMutationLease?: {
        epoch: string;
        grantedAt: number;
        expiresAt: number;
        baselineHash: string;
        revokedAt?: number;
        revokeReason?: string;
      };
    };
    hub?: {
      enabled?: boolean;
      /** 绘图默认关闭；untilTick 到期自动停止，minBucket 默认 8000。 */
      visuals?: { enabled?: boolean; untilTick?: number; minBucket?: number };
      hubRoomName?: string;
      /** @deprecated Upgraders are now maintained automatically in every owned room. */
      upgraderRoomNames?: string[];
      planInterval?: number;
      reservePerRoom?: number;
      hubReservePerCompound?: number;
      /** HUB 专用 OH 的补库目标，与 T3 周转库存分开。 */
      hubOnlyReservePerCompound?: number;
      targetCompounds?: ResourceConstant[];
      storagePauseFreeCapacity?: number;
      surplusThreshold?: number;
      internalOnly?: boolean;
      marketSellEnabled?: boolean;
      /** When true (default), non-T3 surplus stays local; only T3 centralizes to hub. */
      distributedStorage?: boolean;
    };
    factoryControl?: {
      enabled?: boolean;
      hub?: {
        enabled?: boolean;
        planInterval?: number;
        productTarget?: number;
        mineralFloor?: number;
        energyFloor?: number;
        energyTarget?: number;
        energyCompressionStart?: number;
      };
      terminalEnergyReserve?: number;
      market?: {
        enabled?: boolean;
        sellResources?: ResourceConstant[];
        minSellPrice?: Partial<Record<ResourceConstant, number>>;
        minNetCredits?: number;
        minOrderAmount?: number;
        minPriceRatio?: number;
        maxEnergyCostRatio?: number;
        orderBlacklist?: string[];
        orderAllowlist?: string[];
        roomAllowlist?: string[];
        purchaseEnabled?: boolean;
        maxBuyPrice?: Partial<Record<ResourceConstant, number>>;
        maxBatch?: number;
        dailyBudget?: number;
        creditReserve?: number;
        buyResources?: ResourceConstant[];
      };
      targetQueue?: ResourceConstant[];
      targets?: Array<{
        resource: ResourceConstant;
        targetAmount?: number;
        cap?: number;
      }>;
      resourceFloors?: Partial<Record<ResourceConstant, number>>;
      productionCaps?: Partial<Record<ResourceConstant, number>>;
      sleepSettings?: {
        cooldownOnError?: number;
        cooldownOnMissing?: number;
        maxSleepTicks?: number;
      };
      rooms?: Record<
        string,
        {
          enabled?: boolean;
          targetQueue?: ResourceConstant[];
          targets?: Array<{
            resource: ResourceConstant;
            targetAmount?: number;
            cap?: number;
          }>;
          resourceFloors?: Partial<Record<ResourceConstant, number>>;
          productionCaps?: Partial<Record<ResourceConstant, number>>;
          sleepTicks?: number;
          managedBy?: "hubFactoryPlanner";
          drainOnly?: boolean;
        }
      >;
    };
    colonizationSupport?: Record<string, {
      enabled: boolean;
      sourceRoom: string;
      runId?: string;
      routeRooms?: string[];
      allowedTransitRooms?: string[];
    }>;
    remoteMining?: {
      /** 按外矿房名指定常驻防守，母房不匹配时不生效。 */
      guardedRooms?: Record<string, { sourceRoom: string; enemyUsername: string }>;
      /** 允许在 RCL7 之前启动邻房外矿的母房。 */
      earlyRooms?: string[];
      enabled?: boolean;
      scanInterval?: number;
      roadInterval?: number;
      scoutTimeout?: number;
      maxRemoteRoomsPerSourceRoom?: number;
      maintenanceReserveEnergy?: number;
      maxRemoteSitesPerRun?: number;
      remoteSafeTicksToResume?: number;
      remoteReservationRenewAt?: number;
    };
  }
}

export {};
