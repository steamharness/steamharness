export interface UserModelPlanOffer {
  name: string;
  description?: string;
  price: string;
  url: string;
  kind?: 'subscription' | 'pack';
  days?: number | null;
  quotaUsd?: number;
  daily?: number;
  weekly?: number;
  monthly?: number;
  icon?: string;
}
export interface UserModelPlans { url: string; offers: UserModelPlanOffer[] }
