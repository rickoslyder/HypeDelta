import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { getResearchers } from "@/lib/db";
import {
  classifyAuthorBucket,
  classifySentiment,
  safeBullishness,
} from "@hypedelta/core";
import { Users, MessageSquare, TrendingUp, Building2 } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function ResearchersPage() {
  const researchers = await getResearchers(30);

  const labResearchers = researchers.filter((r) => classifyAuthorBucket(r.category) === "lab");
  const critics = researchers.filter((r) => classifyAuthorBucket(r.category) === "critic");
  const independents = researchers.filter((r) => classifyAuthorBucket(r.category) === "independent");

  return (
    <div className="w-full px-4 md:px-8 lg:px-12 py-8">
      <div className="mb-8">
        <h1 className="text-3xl font-bold mb-2">Researchers</h1>
        <p className="text-muted-foreground">
          Browse AI researchers and critics. See their claims and prediction accuracy.
        </p>
      </div>

      {/* Summary stats */}
      <div className="grid gap-4 md:grid-cols-3 mb-8">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Lab Researchers</CardTitle>
            <Building2 className="h-4 w-4 text-blue-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{labResearchers.length}</div>
            <p className="text-xs text-muted-foreground">
              From major AI labs
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Critics</CardTitle>
            <Users className="h-4 w-4 text-orange-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{critics.length}</div>
            <p className="text-xs text-muted-foreground">
              Independent critics and skeptics
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Claims</CardTitle>
            <MessageSquare className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {researchers.reduce((sum, r) => sum + Number(r.claim_count), 0)}
            </div>
            <p className="text-xs text-muted-foreground">
              In the last 30 days
            </p>
          </CardContent>
        </Card>
      </div>

      {labResearchers.length > 0 && (
        <div className="mb-8">
          <h2 className="text-xl font-semibold mb-4 flex items-center gap-2">
            <Building2 className="h-5 w-5 text-blue-500" />
            Lab Researchers
          </h2>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {labResearchers.map((researcher) => (
              <ResearcherCard key={researcher.handle} researcher={researcher} />
            ))}
          </div>
        </div>
      )}

      {critics.length > 0 && (
        <div className="mb-8">
          <h2 className="text-xl font-semibold mb-4 flex items-center gap-2">
            <Users className="h-5 w-5 text-orange-500" />
            Critics & Skeptics
          </h2>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {critics.map((researcher) => (
              <ResearcherCard key={researcher.handle} researcher={researcher} />
            ))}
          </div>
        </div>
      )}

      {independents.length > 0 && (
        <div className="mb-8">
          <h2 className="text-xl font-semibold mb-4 flex items-center gap-2">
            <TrendingUp className="h-5 w-5 text-green-500" />
            Independent Researchers
          </h2>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {independents.map((researcher) => (
              <ResearcherCard key={researcher.handle} researcher={researcher} />
            ))}
          </div>
        </div>
      )}

      {researchers.length === 0 && (
        <div className="flex flex-col items-center justify-center min-h-[300px] text-center">
          <Users className="h-12 w-12 text-muted-foreground mb-4" />
          <h2 className="text-xl font-semibold mb-2">No Researchers Found</h2>
          <p className="text-muted-foreground">
            Add sources and process content to see researchers appear here.
          </p>
        </div>
      )}
    </div>
  );
}

interface ResearcherCardProps {
  researcher: {
    handle: string;
    name: string | null;
    category: string | null;
    affiliation: string | null;
    claim_count: number;
    avg_bullishness: number | null;
    prediction_count: number;
  };
}

function ResearcherCard({ researcher }: ResearcherCardProps) {
  const bullishness = safeBullishness(researcher.avg_bullishness);
  const sentiment = classifySentiment(bullishness);
  const claimCount = Number(researcher.claim_count);
  const predictionCount = Number(researcher.prediction_count);
  const bucket = classifyAuthorBucket(researcher.category);

  return (
    <Link href={`/researchers/${encodeURIComponent(researcher.handle)}`}>
      <Card className="hover:bg-accent transition-colors cursor-pointer h-full">
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span className="text-lg">@{researcher.handle}</span>
            <Badge
              variant={bucket === "lab" ? "default" : bucket === "critic" ? "secondary" : "outline"}
              className="capitalize"
            >
              {researcher.category?.replace("_", " ") || "Unknown"}
            </Badge>
          </CardTitle>
          {(researcher.name || researcher.affiliation) && (
            <CardDescription>
              {researcher.name}
              {researcher.name && researcher.affiliation && " • "}
              {researcher.affiliation}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Claims (30d)</span>
              <span className="font-medium">{claimCount}</span>
            </div>
            {predictionCount > 0 && (
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Predictions</span>
                <span className="font-medium">{predictionCount}</span>
              </div>
            )}
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>Avg. Sentiment</span>
                <span
                  className={
                    sentiment === "bullish"
                      ? "text-green-600 dark:text-green-400"
                      : sentiment === "bearish"
                      ? "text-red-600 dark:text-red-400"
                      : "text-amber-600 dark:text-amber-400"
                  }
                >
                  {sentiment === "bullish" ? "Bullish" : sentiment === "bearish" ? "Bearish" : "Neutral"}{" "}
                  ({Math.round(bullishness * 100)}%)
                </span>
              </div>
              <div className="h-2 bg-muted rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    sentiment === "bullish"
                      ? "bg-green-500"
                      : sentiment === "bearish"
                      ? "bg-red-500"
                      : "bg-amber-500"
                  }`}
                  style={{ width: `${bullishness * 100}%` }}
                />
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}
