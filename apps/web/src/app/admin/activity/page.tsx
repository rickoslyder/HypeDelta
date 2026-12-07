import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  getSynthesisHistory,
  getContentStats,
  getRecentActivity,
  getDailyClaimStats,
  type ActivityItem,
} from "@/lib/db";
import { formatRelativeTime } from "@hypedelta/core";
import {
  ArrowLeft,
  Activity,
  FileText,
  Sparkles,
  CheckCircle,
  TrendingUp,
  Database,
} from "lucide-react";

export const dynamic = "force-dynamic";

export default async function ActivityPage() {
  const [activity, contentStats, dailyStats, syntheses] = await Promise.all([
    getRecentActivity(),
    getContentStats(),
    getDailyClaimStats(),
    getSynthesisHistory(5),
  ]);

  const getActivityIcon = (type: ActivityItem["type"]) => {
    switch (type) {
      case "fetch":
        return <Database className="h-4 w-4 text-blue-500" />;
      case "process":
        return <Sparkles className="h-4 w-4 text-purple-500" />;
      case "synthesis":
        return <TrendingUp className="h-4 w-4 text-green-500" />;
    }
  };

  const getActivityBadge = (type: ActivityItem["type"]) => {
    switch (type) {
      case "fetch":
        return <Badge variant="outline" className="text-blue-600">Fetch</Badge>;
      case "process":
        return <Badge variant="outline" className="text-purple-600">Process</Badge>;
      case "synthesis":
        return <Badge variant="outline" className="text-green-600">Synthesis</Badge>;
    }
  };

  const maxDailyCount = dailyStats.reduce(
    (max, d) => Math.max(max, parseInt(d.claims, 10) || 0),
    0
  );

  return (
    <div className="w-full px-4 md:px-8 lg:px-12 py-8">
      <Link
        href="/admin"
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mb-6"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Admin
      </Link>

      <div className="mb-8">
        <h1 className="text-3xl font-bold mb-2">Activity Log</h1>
        <p className="text-muted-foreground">
          Recent system operations and processing activity.
        </p>
      </div>

      {/* Quick Stats */}
      <div className="grid gap-4 md:grid-cols-4 mb-8">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Content Today</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{contentStats.content_last_24h}</div>
            <p className="text-xs text-muted-foreground">items fetched</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Processing Queue</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{contentStats.unprocessed_content}</div>
            <p className="text-xs text-muted-foreground">pending items</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Total Processed</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{contentStats.processed_content}</div>
            <p className="text-xs text-muted-foreground">all time</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Syntheses</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{syntheses.length}</div>
            <p className="text-xs text-muted-foreground">last 30 days</p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        {/* Activity Feed */}
        <Card className="md:col-span-1">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity className="h-5 w-5" />
              Recent Activity
            </CardTitle>
            <CardDescription>
              Last 50 operations across all types
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-3 max-h-[500px] overflow-y-auto">
              {activity.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-8">
                  No recent activity
                </p>
              ) : (
                activity.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start gap-3 p-3 rounded-lg border bg-background hover:bg-muted/50 transition-colors"
                  >
                    <div className="mt-0.5">{getActivityIcon(item.type)}</div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        {getActivityBadge(item.type)}
                        <span className="text-xs text-muted-foreground">
                          {formatRelativeTime(item.timestamp)}
                        </span>
                      </div>
                      <p className="text-sm">{item.details}</p>
                    </div>
                    {item.count !== undefined && (
                      <Badge variant="secondary" className="shrink-0">
                        {item.count}
                      </Badge>
                    )}
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>

        {/* Daily Claims Chart */}
        <Card className="md:col-span-1">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Claims Per Day
            </CardTitle>
            <CardDescription>
              Claims extracted over the last 14 days
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {dailyStats.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-8">
                  No data available
                </p>
              ) : (
                dailyStats.map((day) => {
                  const count = parseInt(day.claims, 10) || 0;
                  const percentage = maxDailyCount > 0 ? (count / maxDailyCount) * 100 : 0;

                  return (
                    <div key={day.day} className="flex items-center gap-3">
                      <span className="text-xs text-muted-foreground w-20 shrink-0">
                        {new Date(day.day).toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                        })}
                      </span>
                      <div className="flex-1 h-6 bg-muted rounded-sm overflow-hidden">
                        <div
                          className="h-full bg-primary/60 rounded-sm transition-all"
                          style={{ width: `${percentage}%` }}
                        />
                      </div>
                      <span className="text-sm font-medium w-10 text-right">{count}</span>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>

        {/* Recent Syntheses */}
        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Sparkles className="h-5 w-5" />
              Recent Syntheses
            </CardTitle>
            <CardDescription>
              Generated digest summaries
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {syntheses.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-8">
                  No syntheses generated yet
                </p>
              ) : (
                syntheses.map((synthesis) => (
                  <div
                    key={synthesis.id}
                    className="flex items-center justify-between p-4 rounded-lg border bg-background"
                  >
                    <div className="flex items-center gap-3">
                      <CheckCircle className="h-5 w-5 text-green-500" />
                      <div>
                        <p className="font-medium">Weekly Digest</p>
                        <p className="text-sm text-muted-foreground">
                          {synthesis.lookback_days} day lookback period
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-4">
                      <div className="text-right">
                        <p className="text-sm font-medium">
                          {new Date(synthesis.generated_at).toLocaleDateString("en-US", {
                            weekday: "short",
                            month: "short",
                            day: "numeric",
                          })}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {new Date(synthesis.generated_at).toLocaleTimeString("en-US", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </p>
                      </div>
                      <Link
                        href="/digest"
                        className="text-sm text-primary hover:underline"
                      >
                        View →
                      </Link>
                    </div>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
