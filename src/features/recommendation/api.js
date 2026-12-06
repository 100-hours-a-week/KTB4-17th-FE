import { apiRequest } from "../../shared/api/client.js";

const batchPath = "/api/v1/recommendation-batches";

export const saveRecommendationPass = (targetUserId) =>
  apiRequest(
    `/api/v1/users/me/recommendation-passes/${encodeURIComponent(targetUserId)}`,
    { method: "PUT" },
  );

export const activeBatch = () =>
  apiRequest(`${batchPath}/active`, { method: "POST" });

export const prepareReadyBatch = () =>
  apiRequest(`${batchPath}/ready`, { method: "POST" });

export const transitionBatch = (activeBatchId) =>
  apiRequest(`${batchPath}/${activeBatchId}/transition`, { method: "POST" });

export const recommendationItems = (batchId, cursor) => {
  const params = new URLSearchParams();
  if (cursor != null) params.set("cursor", String(cursor));
  const query = params.size ? `?${params.toString()}` : "";
  return apiRequest(`${batchPath}/${batchId}/items${query}`, {
    cache: "no-store",
  });
};
