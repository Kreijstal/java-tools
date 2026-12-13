import java.awt.Point;
import java.awt.geom.Point2D;

public class ClosedAwtPoint {
  public static void main(String[] args) {
    Point[] corners = { new Point(12, -5), new Point(37, 20) };
    Object first = corners[0];
    System.out.println(first instanceof Point2D);
    System.out.println(corners[1].x - corners[0].x);
    System.out.println(corners[0].y);
    Point2D position = (Point2D) first;
    position.setLocation(2.5, -4.5);
    System.out.println((int) position.getX() + corners[0].y);
  }
}
